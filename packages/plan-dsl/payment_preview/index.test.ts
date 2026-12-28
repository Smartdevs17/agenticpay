import { describe, expect, it, vi } from 'vitest';
import {
  PAYMENT_PREVIEW_HTTP_STATUS,
  PaymentPreviewError,
  canExecutePreview,
  computePaymentPreviewDigest,
  createPaymentPreview,
  expirePreviewIfNeeded,
  parsePaymentPreviewPolicy,
  paymentPreviewPolicyDigest,
  recordReviewDecision,
  type PaymentPreviewInput,
} from './index';

const POLICY_SRC = `
  # High-value USD transfers require dual human approval
  rule high_value   when amount>=100000 currency=USD -> require_review reviewers=2 sla=4h
  # Cross-border wires need single reviewer sign-off
  rule cross_border when cross_border=true channel=wire -> require_review reviewers=1 sla=2h
  # Extreme risk is blocked immediately
  rule high_risk    when risk>=90 -> block reason=high_risk_score
  default           -> auto_approve
`;

const T = 1_800_000_000_000;

function baseInput(overrides: Partial<PaymentPreviewInput> = {}): PaymentPreviewInput {
  return {
    previewId: 'prev_101',
    tenantId: 'tenant-a',
    currency: 'USD',
    subtotalMinor: 50_000,
    feeMinor: 1_500,
    taxMinor: 500,
    recipientId: 'acct_dest_1',
    channel: 'card',
    crossBorder: false,
    riskScore: 15,
    createdAt: T,
    reference: 'inv-2026-01',
    ...overrides,
  };
}

function errorCodeOf(fn: () => unknown): [string | undefined, number | undefined] {
  try {
    fn();
  } catch (err) {
    if (err instanceof PaymentPreviewError) return [err.code, err.line];
    throw err;
  }
  return [undefined, undefined];
}

describe('payment preview HITL policy DSL', () => {
  it('parses rules, conditions, SLA durations, and default outcome', () => {
    const policy = parsePaymentPreviewPolicy('tenant-a', POLICY_SRC);
    expect(policy.rules).toHaveLength(3);
    expect(policy.rules[0]).toMatchObject({
      id: 'high_value',
      action: 'require_review',
      requiredReviewers: 2,
      slaMs: 4 * 3_600_000,
      conditions: { amountMinMinor: 100_000, currency: 'USD' },
    });
    expect(policy.rules[1]).toMatchObject({
      id: 'cross_border',
      action: 'require_review',
      requiredReviewers: 1,
      slaMs: 2 * 3_600_000,
      conditions: { crossBorder: true, channel: 'wire' },
    });
    expect(policy.rules[2]).toMatchObject({
      id: 'high_risk',
      action: 'block',
      reason: 'high_risk_score',
      conditions: { riskMin: 90 },
    });
    expect(policy.defaultOutcome).toEqual({
      action: 'auto_approve',
      requiredReviewers: 0,
      slaMs: null,
      reason: null,
    });
  });

  it('produces deterministic policy digests insensitive to comments/whitespace', async () => {
    const a = parsePaymentPreviewPolicy('tenant-a', POLICY_SRC);
    const b = parsePaymentPreviewPolicy(
      'tenant-a',
      `rule high_value when amount>=100000 currency=USD -> require_review reviewers=2 sla=4h
rule cross_border when cross_border=true channel=wire -> require_review reviewers=1 sla=2h
rule high_risk when risk>=90 -> block reason=high_risk_score
default -> auto_approve`,
    );
    expect(await paymentPreviewPolicyDigest(a)).toBe(await paymentPreviewPolicyDigest(b));
  });

  it('rejects malformed policies with structured error codes and line numbers', () => {
    expect(errorCodeOf(() => parsePaymentPreviewPolicy('bad tenant!', POLICY_SRC))).toEqual([
      'INVALID_TENANT',
      undefined,
    ]);
    expect(errorCodeOf(() => parsePaymentPreviewPolicy('tenant-a', '   # only comments\n'))).toEqual([
      'EMPTY_POLICY',
      undefined,
    ]);
    expect(
      errorCodeOf(() =>
        parsePaymentPreviewPolicy('tenant-a', 'rule r1 when amount>=100 -> require_review reviewers=9'),
      ),
    ).toEqual(['INVALID_REVIEWERS', 1]);
    expect(
      errorCodeOf(() =>
        parsePaymentPreviewPolicy('tenant-a', 'rule r1 when amount>=100 -> require_review sla=1m'),
      ),
    ).toEqual(['INVALID_SLA', 1]);
    expect(
      errorCodeOf(() =>
        parsePaymentPreviewPolicy(
          'tenant-a',
          'rule dup when risk>=10 -> block\nrule dup when risk>=20 -> block',
        ),
      ),
    ).toEqual(['DUPLICATE_RULE', 2]);
    expect(PAYMENT_PREVIEW_HTTP_STATUS.DIGEST_MISMATCH).toBe(409);
    expect(PAYMENT_PREVIEW_HTTP_STATUS.PREVIEW_EXPIRED).toBe(410);
  });
});

describe('payment preview creation & HITL review state machine', () => {
  it('auto-approves low-risk payments matching default and emits observability hooks', async () => {
    const policy = parsePaymentPreviewPolicy('tenant-a', POLICY_SRC);
    const onLog = vi.fn();
    const onMetric = vi.fn();
    const onTrace = vi.fn();

    const preview = await createPaymentPreview(policy, baseInput(), { onLog, onMetric, onTrace });

    expect(preview.totalMinor).toBe(52_000);
    expect(preview.matchedRuleId).toBe('default');
    expect(preview.action).toBe('auto_approve');
    expect(preview.status).toBe('approved');
    expect(preview.reviewSlaAt).toBeNull();
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(canExecutePreview(preview, T + 1000)).toBe(true);
    expect(onLog).toHaveBeenCalledWith('payment_preview.created', expect.objectContaining({ status: 'approved' }));
    expect(onMetric).toHaveBeenCalledWith('payment_preview.created', 1, expect.objectContaining({ action: 'auto_approve' }));
    expect(onTrace).toHaveBeenCalledWith('payment_preview.evaluate', expect.objectContaining({ matchedRuleId: 'default' }));
  });

  it('requires dual human approval for high-value USD payments and enforces digest binding', async () => {
    const policy = parsePaymentPreviewPolicy('tenant-a', POLICY_SRC);
    const preview = await createPaymentPreview(
      policy,
      baseInput({ subtotalMinor: 120_000, feeMinor: 2_000, taxMinor: 0 }),
    );

    expect(preview.matchedRuleId).toBe('high_value');
    expect(preview.status).toBe('pending_review');
    expect(preview.requiredReviewers).toBe(2);
    expect(preview.reviewSlaAt).toBe(T + 4 * 3_600_000);
    expect(canExecutePreview(preview, T + 1000)).toBe(false);

    // Tampered digest is rejected
    expect(() =>
      recordReviewDecision(preview, {
        reviewerId: 'alice',
        decision: 'approve',
        expectedDigest: '0'.repeat(64),
        decidedAt: T + 60_000,
      }),
    ).toThrow(PaymentPreviewError);

    // First approval keeps status pending_review
    const afterFirst = recordReviewDecision(preview, {
      reviewerId: 'alice',
      decision: 'approve',
      expectedDigest: preview.previewDigest,
      note: 'Verified invoice',
      decidedAt: T + 60_000,
    });
    expect(afterFirst.status).toBe('pending_review');
    expect(canExecutePreview(afterFirst, T + 61_000)).toBe(false);

    // Same reviewer cannot vote twice
    expect(
      errorCodeOf(() =>
        recordReviewDecision(afterFirst, {
          reviewerId: 'alice',
          decision: 'approve',
          expectedDigest: preview.previewDigest,
          decidedAt: T + 62_000,
        }),
      )[0],
    ).toBe('DUPLICATE_REVIEWER');

    // Second distinct reviewer satisfies quorum
    const afterSecond = recordReviewDecision(afterFirst, {
      reviewerId: 'bob',
      decision: 'approve',
      expectedDigest: preview.previewDigest,
      decidedAt: T + 120_000,
    });
    expect(afterSecond.status).toBe('approved');
    expect(afterSecond.reviews).toHaveLength(2);
    expect(canExecutePreview(afterSecond, T + 121_000)).toBe(true);
    // Cannot execute after expiry
    expect(canExecutePreview(afterSecond, afterSecond.expiresAt)).toBe(false);
  });

  it('short-circuits to rejected on any human rejection and forbids further transitions', async () => {
    const policy = parsePaymentPreviewPolicy('tenant-a', POLICY_SRC);
    const preview = await createPaymentPreview(
      policy,
      baseInput({ subtotalMinor: 150_000 }),
    );
    const rejected = recordReviewDecision(preview, {
      reviewerId: 'risk-ops-1',
      decision: 'reject',
      expectedDigest: preview.previewDigest,
      note: 'Unrecognized beneficiary',
      decidedAt: T + 30_000,
    });
    expect(rejected.status).toBe('rejected');
    expect(canExecutePreview(rejected, T + 31_000)).toBe(false);

    expect(
      errorCodeOf(() =>
        recordReviewDecision(rejected, {
          reviewerId: 'risk-ops-2',
          decision: 'approve',
          expectedDigest: preview.previewDigest,
          decidedAt: T + 32_000,
        }),
      )[0],
    ).toBe('UNAUTHORIZED_TRANSITION');
  });

  it('blocks high-risk previews and expires overdue pending previews', async () => {
    const policy = parsePaymentPreviewPolicy('tenant-a', POLICY_SRC);
    const blocked = await createPaymentPreview(policy, baseInput({ riskScore: 95 }));
    expect(blocked.status).toBe('blocked');
    expect(blocked.blockReason).toBe('high_risk_score');
    expect(canExecutePreview(blocked, T + 1000)).toBe(false);

    const pending = await createPaymentPreview(
      policy,
      baseInput({ crossBorder: true, channel: 'wire', expiresAt: T + 3_600_000 }),
    );
    expect(pending.status).toBe('pending_review');
    expect(
      errorCodeOf(() =>
        recordReviewDecision(pending, {
          reviewerId: 'alice',
          decision: 'approve',
          expectedDigest: pending.previewDigest,
          decidedAt: T + 3_600_000,
        }),
      )[0],
    ).toBe('PREVIEW_EXPIRED');

    const expired = expirePreviewIfNeeded(pending, T + 3_600_000);
    expect(expired.status).toBe('expired');
    expect(await computePaymentPreviewDigest(pending)).toBe(pending.previewDigest);
  });
});
