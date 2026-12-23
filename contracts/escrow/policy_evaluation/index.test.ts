import { describe, expect, it } from 'vitest';
import {
  evaluateSelfServePolicy,
  type PolicyTelemetryEvent,
  type SelfServePolicyContext,
} from './index';

function makeContext(overrides: Partial<SelfServePolicyContext> = {}): SelfServePolicyContext {
  return {
    requestId: 'req-pol-1',
    tenantId: 'tenant-self-1',
    actorId: 'user-7',
    action: 'create_escrow',
    amountMinor: 100_000,
    countryCode: 'US',
    kycVerified: true,
    lockupSeconds: 600,
    actionsUsedToday: 2,
    ...overrides,
  };
}

describe('contracts/escrow/policy_evaluation (#1719)', () => {
  it('allows compliant self-serve escrow flows and emits telemetry', () => {
    const events: PolicyTelemetryEvent[] = [];
    const res = evaluateSelfServePolicy(makeContext(), undefined, {
      clock: () => 1_700_000_000_000,
      onTelemetry: (e) => events.push(e),
    });

    expect(res.decision).toBe('allow');
    expect(res.allowed).toBe(true);
    expect(res.matchedRules).toHaveLength(0);
    expect(events[0].type).toBe('policy.evaluated');
  });

  it('requires step-up on high-value flows and enforces deny-overrides precedence', () => {
    const stepUp = evaluateSelfServePolicy(makeContext({ amountMinor: 750_000 }));
    expect(stepUp.decision).toBe('require_step_up');
    expect(stepUp.allowed).toBe(false);
    expect(stepUp.matchedRules.map((m) => m.ruleId)).toEqual(['step-up-high-value']);

    const denied = evaluateSelfServePolicy(
      makeContext({ amountMinor: 750_000, kycVerified: false, countryCode: 'KP', lockupSeconds: 60 }),
    );
    expect(denied.decision).toBe('deny');
    expect(denied.matchedRules.map((m) => m.ruleId)).toEqual([
      'deny-sanctioned-jurisdiction',
      'deny-unverified-kyc',
      'step-up-high-value',
      'deny-short-lockup',
    ]);
  });

  it('rejects malformed input contexts fail-closed', () => {
    expect(() => evaluateSelfServePolicy(makeContext({ countryCode: 'USA' }))).toThrow(/countryCode/);
    expect(() => evaluateSelfServePolicy(makeContext({ amountMinor: -10 }))).toThrow(/amountMinor/);
  });
});
