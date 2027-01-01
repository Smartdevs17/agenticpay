import { describe, expect, it } from 'vitest';
import {
  buildDefaultSelfServeProfile,
  evaluateSelfServePolicy,
  SelfServePolicyError,
  simulateSelfServePolicy,
  type SelfServeEvaluationInput,
} from './index.js';

const NOW = 1_760_000_000;

function makeInput(overrides: Partial<SelfServeEvaluationInput> = {}): SelfServeEvaluationInput {
  return {
    escrowId: 'esc_self_serve_01',
    flow: 'checkout',
    actorId: 'usr_merchant_1',
    nowSeconds: NOW,
    intent: {
      paymentId: 'pay_01',
      amountMinor: 10_000n,
      currency: 'USD',
      destination: 'acct_vendor_01',
      createdAt: NOW - 10,
    },
    ...overrides,
  };
}

describe('contracts/escrow/policy_evaluation (self-serve flows)', () => {
  it('allows a compliant self-serve checkout intent below step-up threshold', () => {
    const profile = buildDefaultSelfServeProfile('tenant_acme', 'checkout', 'starter', 'USD');
    const decision = evaluateSelfServePolicy(profile, makeInput());

    expect(decision.outcome).toBe('allow');
    expect(decision.allowed).toBe(true);
    expect(decision.stepUpRequired).toBe(false);
    expect(decision.violations).toEqual([]);
    expect(decision.rollingDailyVolumeMinor).toBe('10000');
  });

  it('requires step-up verification when amount exceeds stepUpThresholdMinor and allows once verified', () => {
    const profile = buildDefaultSelfServeProfile('tenant_acme', 'checkout', 'starter', 'USD');
    const highInput = makeInput({
      intent: {
        paymentId: 'pay_02',
        amountMinor: 50_000n,
        currency: 'USD',
        destination: 'acct_vendor_01',
        createdAt: NOW - 5,
      },
    });

    const unverified = evaluateSelfServePolicy(profile, highInput);
    expect(unverified.outcome).toBe('require_step_up');
    expect(unverified.allowed).toBe(false);
    expect(unverified.stepUpRequired).toBe(true);

    const verified = evaluateSelfServePolicy(profile, { ...highInput, stepUpVerified: true });
    expect(verified.outcome).toBe('allow');
    expect(verified.allowed).toBe(true);
    expect(verified.stepUpRequired).toBe(false);
  });

  it('denies on flow mismatch, unauthorized actor, blocked destination, and 24h daily volume cap', () => {
    const profile = {
      ...buildDefaultSelfServeProfile('tenant_acme', 'payout', 'starter', 'USD'),
      allowedActors: ['usr_finance_admin'],
      blockedDestinations: ['acct_sanctioned'],
      maxDailyVolumeMinor: 50_000n,
    };

    const decision = evaluateSelfServePolicy(
      profile,
      makeInput({
        flow: 'checkout',
        actorId: 'usr_untrusted',
        intent: {
          paymentId: 'pay_03',
          amountMinor: 20_000n,
          currency: 'USD',
          destination: 'acct_sanctioned',
          createdAt: NOW - 5,
        },
        history: [
          { at: NOW - 3600, amountMinor: 35_000n, currency: 'USD' },
          // Outside 24h window — must be ignored
          { at: NOW - 90_000, amountMinor: 999_999n, currency: 'USD' },
        ],
      }),
    );

    expect(decision.outcome).toBe('deny');
    expect(decision.allowed).toBe(false);
    expect(decision.rollingDailyVolumeMinor).toBe('55000');
    const codes = decision.violations.map((v) => v.code);
    expect(codes).toContain('FLOW_MISMATCH');
    expect(codes).toContain('ACTOR_NOT_ALLOWED');
    expect(codes).toContain('DESTINATION_BLOCKED');
    expect(codes).toContain('DAILY_VOLUME_EXCEEDED');
  });

  it('fails closed on invalid profile or malformed intent', () => {
    const profile = buildDefaultSelfServeProfile('tenant_acme', 'checkout', 'sandbox', 'USD');
    expect(() =>
      evaluateSelfServePolicy({ ...profile, revision: 0 }, makeInput()),
    ).toThrow(SelfServePolicyError);

    expect(() =>
      evaluateSelfServePolicy(
        profile,
        makeInput({
          intent: {
            paymentId: 'pay_bad',
            amountMinor: -5n,
            currency: 'USD',
            destination: 'acct_1',
            createdAt: NOW,
          },
        }),
      ),
    ).toThrow(SelfServePolicyError);
  });

  it('simulates candidate policies across mixed intents without mutating state', () => {
    const profile = buildDefaultSelfServeProfile('tenant_acme', 'checkout', 'starter', 'USD');
    const summary = simulateSelfServePolicy(profile, [
      makeInput({ escrowId: 'esc_1' }), // allow (10_000)
      makeInput({
        escrowId: 'esc_2',
        intent: {
          paymentId: 'pay_stepup',
          amountMinor: 40_000n,
          currency: 'USD',
          destination: 'acct_vendor_01',
          createdAt: NOW,
        },
      }), // require_step_up
      makeInput({
        escrowId: 'esc_3',
        intent: {
          paymentId: 'pay_over',
          amountMinor: 999_999n,
          currency: 'USD',
          destination: 'acct_vendor_01',
          createdAt: NOW,
        },
      }), // deny
    ]);

    expect(summary.total).toBe(3);
    expect(summary.allowedCount).toBe(1);
    expect(summary.stepUpCount).toBe(1);
    expect(summary.deniedCount).toBe(1);
  });
});
