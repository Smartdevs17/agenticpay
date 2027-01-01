import { describe, expect, it } from 'vitest';
import {
  buildDefaultSelfServeProfile,
  SelfServePolicyError,
} from '../../../contracts/escrow/policy_evaluation/index.js';
import {
  SelfServePolicyEvaluationService,
  type SelfServePolicyTelemetryEvent,
} from './policy_evaluation.js';

const SECRET = 'self-serve-policy-test-signing-secret-0123456789';
const NOW = 1_760_000_000;

describe('backend/src/lib/policy_evaluation (SelfServePolicyEvaluationService)', () => {
  it('provisions default profile, evaluates, signs, and verifies decisions', async () => {
    const events: SelfServePolicyTelemetryEvent[] = [];
    const service = new SelfServePolicyEvaluationService({
      signingSecret: SECRET,
      decisionTtlSeconds: 120,
      now: () => NOW,
      onEvent: (e) => events.push(e),
    });

    const profile = await service.provisionDefaultProfile('tenant_1', 'checkout', 'starter', 'USD');
    expect(profile.revision).toBe(1);

    const signed = await service.evaluate('tenant_1', {
      escrowId: 'esc_100',
      flow: 'checkout',
      actorId: 'usr_self_serve',
      intent: {
        paymentId: 'pay_100',
        amountMinor: 12_500n,
        currency: 'USD',
        destination: 'acct_merchant_1',
        createdAt: NOW - 5,
      },
    });

    expect(signed.decision.outcome).toBe('allow');
    expect(signed.expiresAt).toBe(NOW + 120);
    expect(service.verifyDecision(signed, NOW + 60)).toEqual({ valid: true });

    // Tampered decision must fail signature verification
    const tampered = {
      ...signed,
      decision: { ...signed.decision, outcome: 'deny' as const },
    };
    expect(service.verifyDecision(tampered, NOW + 60)).toEqual({
      valid: false,
      reason: 'INVALID_SIGNATURE',
    });

    // Expired decision must fail TTL verification
    expect(service.verifyDecision(signed, NOW + 121)).toEqual({
      valid: false,
      reason: 'DECISION_EXPIRED',
    });

    const metrics = service.getMetricsSnapshot();
    expect(metrics.profile_saved).toBe(1);
    expect(metrics.evaluated).toBe(1);
    expect(metrics['outcome.allow']).toBe(1);
    expect(metrics.verification_failed).toBe(2);
    expect(events.map((e) => e.type)).toEqual([
      'self_serve_policy.profile_saved',
      'self_serve_policy.evaluated',
      'self_serve_policy.verification_failed',
      'self_serve_policy.verification_failed',
    ]);
  });

  it('enforces monotonic revisions and fails closed when no profile exists', async () => {
    const service = new SelfServePolicyEvaluationService({
      signingSecret: SECRET,
      now: () => NOW,
    });

    await expect(
      service.evaluate('tenant_missing', {
        escrowId: 'esc_404',
        flow: 'payout',
        actorId: 'usr_1',
        intent: {
          paymentId: 'pay_404',
          amountMinor: 100n,
          currency: 'USD',
          destination: 'acct_1',
          createdAt: NOW,
        },
      }),
    ).rejects.toThrow(SelfServePolicyError);

    const v1 = buildDefaultSelfServeProfile('tenant_2', 'payout', 'starter', 'USD');
    await service.saveProfile(v1);
    await expect(service.saveProfile(v1)).rejects.toThrow(SelfServePolicyError);

    const v2 = await service.saveProfile({ ...v1, revision: 2, stepUpThresholdMinor: 50_000n });
    expect(v2.revision).toBe(2);
    const active = await service.getActiveProfile('tenant_2', 'payout');
    expect(active?.revision).toBe(2);
  });

  it('supports dry-run simulation and isolates throwing telemetry sinks', async () => {
    const service = new SelfServePolicyEvaluationService({
      signingSecret: SECRET,
      now: () => NOW,
      onEvent: () => {
        throw new Error('sink unavailable');
      },
    });

    const candidate = buildDefaultSelfServeProfile('tenant_3', 'refund', 'sandbox', 'USD');
    const sim = service.simulate(candidate, [
      {
        escrowId: 'esc_sim_1',
        flow: 'refund',
        actorId: 'usr_support',
        nowSeconds: NOW,
        intent: {
          paymentId: 'pay_sim_1',
          amountMinor: 2_000n,
          currency: 'USD',
          destination: 'acct_buyer_1',
          createdAt: NOW,
        },
      },
      {
        escrowId: 'esc_sim_2',
        flow: 'refund',
        actorId: 'usr_support',
        nowSeconds: NOW,
        intent: {
          paymentId: 'pay_sim_2',
          amountMinor: 8_000n,
          currency: 'USD',
          destination: 'acct_buyer_2',
          createdAt: NOW,
        },
      },
    ]);

    expect(sim.total).toBe(2);
    expect(sim.allowedCount).toBe(1);
    expect(sim.stepUpCount).toBe(1);
    expect(sim.deniedCount).toBe(0);
    expect(service.getMetricsSnapshot().simulated).toBe(1);
  });

  it('rejects weak signing secrets and invalid TTL values', () => {
    expect(() => new SelfServePolicyEvaluationService({ signingSecret: 'short' })).toThrow();
    expect(
      () =>
        new SelfServePolicyEvaluationService({
          signingSecret: SECRET,
          decisionTtlSeconds: 0,
        }),
    ).toThrow();
  });
});
