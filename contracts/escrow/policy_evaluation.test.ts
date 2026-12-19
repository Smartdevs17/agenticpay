import { describe, expect, it } from 'vitest';
import { PolicyEvaluationError, evaluatePolicy, validatePolicy } from '../../packages/agent-sdk/policy_evaluation/index';
import { createEscrowPolicyEvents, evaluateEscrowRelease } from './policy_evaluation';

const NOW = 1_800_000_000;

const policy = {
  version: 3,
  rules: [
    { id: 'cap', kind: 'max_amount' as const, amountMinor: '100000', currency: 'USD' },
    { id: 'currencies', kind: 'allowed_currencies' as const, currencies: ['USD', 'EUR'] },
    { id: 'destinations', kind: 'allowed_destinations' as const, destinations: ['acct_1', 'acct_2'] },
    { id: 'window', kind: 'time_window' as const, notBefore: NOW - 100, notAfter: NOW + 100 },
    { id: 'burst', kind: 'velocity' as const, maxCount: 2, windowSeconds: 60 },
  ],
};

const intent = {
  paymentId: 'pay_1',
  amountMinor: '50000',
  currency: 'USD',
  destination: 'acct_1',
  createdAt: NOW,
};

describe('shared policy evaluation', () => {
  it('allows when every rule passes', () => {
    const decision = evaluatePolicy(policy, intent, { nowSeconds: NOW, history: [{ at: NOW - 30 }] });
    expect(decision).toMatchObject({ allowed: true, policyVersion: 3, paymentId: 'pay_1', checkedRules: 5, violations: [] });
  });

  it('reports every violated rule in order without short circuit', () => {
    const decision = evaluatePolicy(policy, {
      ...intent,
      amountMinor: '200000',
      currency: 'JPY',
      destination: 'acct_9',
    }, { nowSeconds: NOW + 500, history: [{ at: NOW + 490 }, { at: NOW + 480 }, { at: NOW + 100 }] });

    expect(decision.allowed).toBe(false);
    expect(decision.violations.map((v) => v.code)).toEqual([
      'CURRENCY_NOT_ALLOWED',
      'DESTINATION_NOT_ALLOWED',
      'EXPIRED',
      'VELOCITY_EXCEEDED',
    ]);

    // The cap is currency scoped: it applies to the USD intent.
    const capped = evaluatePolicy(policy, { ...intent, amountMinor: '200000' }, { nowSeconds: NOW });
    expect(capped.violations.map((v) => v.code)).toEqual(['AMOUNT_TOO_HIGH']);
  });

  it('fails closed on malformed policies and intents', () => {
    expect(() => validatePolicy({ version: 1, rules: [{ id: 'a', kind: 'unknown' }] })).toThrow(PolicyEvaluationError);
    expect(() => validatePolicy({ version: 1, rules: [{ id: 'a', kind: 'min_amount', amountMinor: 1 }] })).toThrow(/non-negative integer string/);
    expect(() => validatePolicy({
      version: 1,
      rules: [{ id: 'a', kind: 'max_amount', amountMinor: '1' }, { id: 'a', kind: 'min_amount', amountMinor: '1' }],
    })).toThrow(/duplicated/);
    expect(() => evaluatePolicy({ version: 0, rules: [] }, intent, { nowSeconds: NOW })).toThrow(PolicyEvaluationError);
    expect(() => evaluatePolicy(policy, { ...intent, destination: 'bad destination' }, { nowSeconds: NOW })).toThrow(/destination/);
  });
});

describe('escrow release gate', () => {
  const escrow = {
    escrowId: 'pay_1',
    status: 'funded' as const,
    recipient: 'acct_1',
    amountMinor: '50000',
    currency: 'USD',
    deadline: NOW + 60,
  };

  it('allows a matching, policy compliant release', () => {
    const events = createEscrowPolicyEvents(() => {});
    const decision = evaluateEscrowRelease(escrow, policy, intent, { nowSeconds: NOW, events });
    expect(decision).toMatchObject({ releaseAllowed: true, allowed: true, escrowId: 'pay_1' });
    expect(events.snapshot()).toEqual({ 'escrow_policy.allowed': 1 });
  });

  it('combines escrow binding and policy violations', () => {
    const lines: string[] = [];
    const events = createEscrowPolicyEvents((line) => lines.push(line));
    const decision = evaluateEscrowRelease(
      { ...escrow, status: 'released', deadline: NOW - 1 },
      policy,
      { ...intent, amountMinor: '40000', currency: 'EUR', destination: 'acct_2' },
      { nowSeconds: NOW, events },
    );

    expect(decision.releaseAllowed).toBe(false);
    expect(decision.bindingViolations.map((v) => v.code)).toEqual([
      'ESCROW_NOT_RELEASABLE',
      'ESCROW_EXPIRED',
      'RECIPIENT_MISMATCH',
      'AMOUNT_MISMATCH',
      'CURRENCY_MISMATCH',
    ]);
    expect(JSON.parse(lines[0])).toMatchObject({ event: 'escrow_policy.denied' });
    expect(events.snapshot()['escrow_policy.denied']).toBe(1);
  });

  it('throws on invalid policies and records the rejection', () => {
    const events = createEscrowPolicyEvents(() => {});
    expect(() => evaluateEscrowRelease(escrow, { version: 1, rules: [{}] }, intent, { nowSeconds: NOW, events })).toThrow(PolicyEvaluationError);
    expect(events.snapshot()).toEqual({ 'escrow_policy.invalid.invalid_policy_or_intent': 1 });
  });
});
