import { describe, expect, it } from 'vitest';
import {
  PaymentPreviewHitlEngine,
  computePaymentQuote,
  type PaymentPreviewTelemetry,
} from './index';

describe('PaymentPreviewHitlEngine (#1722)', () => {
  it('auto-approves low-risk same-currency previews below threshold with exact fee math', () => {
    const events: PaymentPreviewTelemetry[] = [];
    const engine = new PaymentPreviewHitlEngine({
      clock: () => 1_000,
      onTelemetry: (e) => events.push(e),
    });

    const preview = engine.createPreview({
      previewId: 'prev-1',
      tenantId: 'tenant-1',
      requesterId: 'agent-1',
      beneficiaryId: 'ben-known',
      amountMinor: 50_000,
      sourceCurrency: 'USD',
      targetCurrency: 'USD',
      feeBps: 25,
    });

    expect(preview.status).toBe('auto_approved');
    expect(preview.requiredApprovals).toBe(0);
    expect(preview.quote.feeMinor).toBe(125);
    expect(preview.quote.netSourceMinor).toBe(49_875);
    expect(events[0].type).toBe('payment_preview.created');
  });

  it('enforces dual-control review and blocks self-approval or duplicate reviewer votes', () => {
    let now = 5_000;
    const engine = new PaymentPreviewHitlEngine({ clock: () => now });

    const preview = engine.createPreview({
      previewId: 'prev-dual',
      tenantId: 'tenant-1',
      requesterId: 'ops-alice',
      beneficiaryId: 'ben-new',
      isNewBeneficiary: true,
      amountMinor: 1_500_000,
      sourceCurrency: 'USD',
      targetCurrency: 'EUR',
      fxRate: 0.92,
    });

    expect(preview.status).toBe('pending_review');
    expect(preview.requiredApprovals).toBe(2);
    expect(preview.triggers).toContain('dual_control_amount');
    expect(preview.triggers).toContain('cross_currency');

    expect(() => engine.submitReview('prev-dual', 'ops-alice', 'approve', 'self')).toThrow(
      /cannot review their own/,
    );

    const firstVote = engine.submitReview('prev-dual', 'reviewer-1', 'approve', 'Invoice verified');
    expect(firstVote.status).toBe('pending_review');

    expect(() => engine.submitReview('prev-dual', 'reviewer-1', 'approve', 'double')).toThrow(
      /already submitted/,
    );

    now += 1_000;
    const secondVote = engine.submitReview('prev-dual', 'reviewer-2', 'approve', 'Treasury signoff');
    expect(secondVote.status).toBe('approved');
    expect(secondVote.decisions).toHaveLength(2);
  });

  it('transitions rejected previews and expires stale pending reviews deterministically', () => {
    let now = 10_000;
    const engine = new PaymentPreviewHitlEngine({
      clock: () => now,
      policy: { reviewTtlMs: 30_000 },
    });

    engine.createPreview({
      previewId: 'prev-rej',
      tenantId: 't-1',
      requesterId: 'u-1',
      beneficiaryId: 'b-1',
      amountMinor: 200_000,
      sourceCurrency: 'USD',
      targetCurrency: 'USD',
    });
    const rej = engine.submitReview('prev-rej', 'rev-1', 'reject', 'Suspicious destination');
    expect(rej.status).toBe('rejected');

    engine.createPreview({
      previewId: 'prev-exp',
      tenantId: 't-1',
      requesterId: 'u-1',
      beneficiaryId: 'b-2',
      amountMinor: 200_000,
      sourceCurrency: 'USD',
      targetCurrency: 'USD',
    });
    now += 31_000;
    const expired = engine.expireStalePreviews();
    expect(expired.map((p) => p.previewId)).toEqual(['prev-exp']);
    expect(() => engine.submitReview('prev-exp', 'rev-1', 'approve', 'too late')).toThrow(/not pending/);
    expect(() =>
      computePaymentQuote({
        previewId: 'x',
        tenantId: 't',
        requesterId: 'r',
        beneficiaryId: 'b',
        amountMinor: 1000,
        sourceCurrency: 'USD',
        targetCurrency: 'EUR',
      }),
    ).toThrow(/fxRate/);
  });
});
