import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SELF_SERVE_TIER_GUARDRAILS,
  PolicyEvaluationError,
  ROLLING_DAY_SECONDS,
  SelfServePolicyError,
  computeAuditFingerprint,
  evaluateSelfServePolicy,
  simulateSelfServePolicyBatch,
  validateSelfServeTenantPolicy,
  type EscrowRecord,
  type SelfServeEvaluationRequest,
  type SelfServeTenantPolicy,
} from './index.js';

const NOW = 1_800_000_000;

function makeTenant(overrides: Partial<SelfServeTenantPolicy> = {}): SelfServeTenantPolicy {
  return {
    tenantId: 'ten_starter_01',
    tier: 'starter',
    enabled: true,
    verifiedDestinations: ['G_MERCHANT_DEST_1'],
    allowedFlows: ['checkout', 'escrow_create', 'escrow_release', 'payout'],
    updatedAt: NOW - 300,
    policy: {
      version: 2,
      rules: [
        { id: 'max_usd', kind: 'max_amount', amountMinor: '400000', currency: 'USD' },
        { id: 'allowed_curr', kind: 'allowed_currencies', currencies: ['USD', 'EUR'] },
        { id: 'burst', kind: 'velocity', maxCount: 5, windowSeconds: 60 },
      ],
    },
    ...overrides,
  };
}

function makeRequest(overrides: Partial<SelfServeEvaluationRequest> = {}): SelfServeEvaluationRequest {
  return {
    requestId: 'req_001',
    flow: 'checkout',
    nowSeconds: NOW,
    intent: {
      paymentId: 'pay_001',
      amountMinor: '100000',
      currency: 'USD',
      destination: 'G_MERCHANT_DEST_1',
      createdAt: NOW - 5,
    },
    ...overrides,
  };
}

function makeEscrow(overrides: Partial<EscrowRecord> = {}): EscrowRecord {
  return {
    escrowId: 'esc_001',
    status: 'funded',
    recipient: 'G_MERCHANT_DEST_1',
    amountMinor: '100000',
    currency: 'USD',
    deadline: NOW + 3600,
    ...overrides,
  };
}

describe('contracts/escrow/policy_evaluation — self-serve policy evaluation', () => {
  it('allows a compliant self-serve checkout below auto-approve threshold', () => {
    const decision = evaluateSelfServePolicy(makeTenant(), makeRequest());
    expect(decision.outcome).toBe('allow');
    expect(decision.allowed).toBe(true);
    expect(decision.requiresReview).toBe(false);
    expect(decision.violations).toEqual([]);
    expect(decision.remediationHints).toEqual([]);
    expect(decision.auditFingerprint).toMatch(/^sspe_[0-9a-f]{16}$/);
    expect(decision.dailyUsage).toEqual({
      countBefore: 0,
      volumeMinorBefore: '0',
      volumeMinorAfter: '100000',
    });
  });

  it('routes clean payments above manualReviewThresholdMinor to require_review', () => {
    const decision = evaluateSelfServePolicy(
      makeTenant(),
      makeRequest({
        intent: {
          paymentId: 'pay_high',
          amountMinor: '300000', // > starter 250,000 review threshold, <= 400,000 rule & 500,000 tier cap
          currency: 'USD',
          destination: 'G_MERCHANT_DEST_1',
          createdAt: NOW,
        },
      }),
    );

    expect(decision.outcome).toBe('require_review');
    expect(decision.allowed).toBe(false);
    expect(decision.requiresReview).toBe(true);
    expect(decision.reviewReason).toContain('250000');
    expect(decision.violations).toEqual([]);
  });

  it('enforces escrow binding on escrow_release flows and combines binding + guardrail violations', () => {
    // Missing escrow on escrow_release fails closed
    const missingEscrow = evaluateSelfServePolicy(
      makeTenant(),
      makeRequest({ flow: 'escrow_release' }),
    );
    expect(missingEscrow.outcome).toBe('deny');
    expect(missingEscrow.guardrailViolations.map((v) => v.code)).toContain('ESCROW_REQUIRED');

    // Valid escrow succeeds
    const ok = evaluateSelfServePolicy(
      makeTenant(),
      makeRequest({ flow: 'escrow_release', escrow: makeEscrow() }),
    );
    expect(ok.outcome).toBe('allow');
    expect(ok.bindingViolations).toEqual([]);

    // Expired & mismatched escrow reports binding violations + actionable hints
    const bad = evaluateSelfServePolicy(
      makeTenant(),
      makeRequest({
        flow: 'escrow_release',
        escrow: makeEscrow({ deadline: NOW - 10, amountMinor: '99999' }),
      }),
    );
    expect(bad.outcome).toBe('deny');
    expect(bad.bindingViolations.map((v) => v.code)).toEqual(['ESCROW_EXPIRED', 'AMOUNT_MISMATCH']);
    expect(bad.remediationHints.map((h) => h.code)).toEqual(['ESCROW_EXPIRED', 'AMOUNT_MISMATCH']);
  });

  it('collects all guardrail and custom policy violations in a single pass with remediation hints', () => {
    const decision = evaluateSelfServePolicy(
      makeTenant({ enabled: false, suspendedReason: 'KYB_PENDING' }),
      makeRequest({
        flow: 'subscription_charge',
        intent: {
          paymentId: 'pay_bad',
          amountMinor: '600000',
          currency: 'JPY',
          destination: 'G_UNVERIFIED',
          createdAt: NOW,
        },
        history: [
          { at: NOW - 10, amountMinor: '2400000' },
          { at: NOW - ROLLING_DAY_SECONDS - 100, amountMinor: '99999999' }, // outside 24h window -> ignored
        ],
      }),
    );

    expect(decision.outcome).toBe('deny');
    const codes = decision.violations.map((v) => v.code);
    expect(codes).toEqual([
      'TENANT_SUSPENDED',
      'FLOW_NOT_PERMITTED',
      'TIER_SINGLE_AMOUNT_EXCEEDED',
      'TIER_CURRENCY_NOT_ALLOWED',
      'DESTINATION_NOT_VERIFIED',
      'TIER_DAILY_VOLUME_EXCEEDED',
      'CURRENCY_NOT_ALLOWED',
    ]);
    expect(decision.dailyUsage.countBefore).toBe(1);
    expect(decision.dailyUsage.volumeMinorBefore).toBe('2400000');
    expect(decision.remediationHints.find((h) => h.code === 'TENANT_SUSPENDED')?.selfServeResolvable).toBe(false);
    expect(decision.remediationHints.find((h) => h.code === 'DESTINATION_NOT_VERIFIED')?.selfServeResolvable).toBe(true);
  });

  it('rejects tenant guardrail overrides that attempt to exceed tier ceilings', () => {
    const starterCap = DEFAULT_SELF_SERVE_TIER_GUARDRAILS.starter.maxSingleAmountMinor;
    expect(() =>
      validateSelfServeTenantPolicy(
        makeTenant({
          overrideGuardrails: { maxSingleAmountMinor: starterCap + 1n },
        }),
      ),
    ).toThrow(SelfServePolicyError);

    expect(() =>
      validateSelfServeTenantPolicy(
        makeTenant({
          overrideGuardrails: { allowedCurrencies: ['JPY'] },
        }),
      ),
    ).toThrow(/not permitted for tier starter/);
  });

  it('fails closed on malformed tenant policy, request, or payment intent', () => {
    expect(() => validateSelfServeTenantPolicy({ tenantId: 'bad id!' })).toThrow(SelfServePolicyError);
    expect(() => evaluateSelfServePolicy(makeTenant(), { requestId: '' })).toThrow(SelfServePolicyError);
    expect(() =>
      evaluateSelfServePolicy(
        makeTenant(),
        makeRequest({
          intent: {
            paymentId: 'pay_bad_amount',
            amountMinor: '-50',
            currency: 'USD',
            destination: 'G_MERCHANT_DEST_1',
            createdAt: NOW,
          },
        }),
      ),
    ).toThrow(PolicyEvaluationError);
  });

  it('simulates a batch of self-serve requests in dry-run mode and produces deterministic fingerprints', () => {
    const summary = simulateSelfServePolicyBatch(makeTenant(), [
      makeRequest({ requestId: 'req_sim_1' }),
      makeRequest({
        requestId: 'req_sim_2',
        intent: {
          paymentId: 'pay_sim_2',
          amountMinor: '300000',
          currency: 'USD',
          destination: 'G_MERCHANT_DEST_1',
          createdAt: NOW,
        },
      }),
      makeRequest({
        requestId: 'req_sim_3',
        intent: {
          paymentId: 'pay_sim_3',
          amountMinor: '900000',
          currency: 'USD',
          destination: 'G_MERCHANT_DEST_1',
          createdAt: NOW,
        },
      }),
    ]);

    expect(summary.total).toBe(3);
    expect(summary.allowed).toBe(1);
    expect(summary.requireReview).toBe(1);
    expect(summary.denied).toBe(1);
    expect(summary.decisions.every((d) => d.dryRun)).toBe(true);

    const fp1 = computeAuditFingerprint(['a', 'b', 'c']);
    const fp2 = computeAuditFingerprint(['a', 'b', 'c']);
    expect(fp1).toBe(fp2);
  });
});
