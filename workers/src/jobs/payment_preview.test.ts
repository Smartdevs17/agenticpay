import { describe, expect, it, vi } from 'vitest';
import { PaymentPreviewHitlEngine } from '../../../packages/plan-dsl/payment_preview';
import { runPaymentPreviewHitlSweep } from './payment_preview';

describe('workers/src/jobs/payment_preview HITL sweep (#1722)', () => {
  it('expires overdue previews, reminds aging pending previews, and isolates notifier failures', async () => {
    let now = 100_000;
    const engine = new PaymentPreviewHitlEngine({
      clock: () => now,
      policy: { reviewTtlMs: 600_000 },
    });

    engine.createPreview({
      previewId: 'p-old',
      tenantId: 't-1',
      requesterId: 'u-1',
      beneficiaryId: 'b-1',
      amountMinor: 250_000,
      sourceCurrency: 'USD',
      targetCurrency: 'USD',
    });

    now += 350_000;
    engine.createPreview({
      previewId: 'p-aging',
      tenantId: 't-1',
      requesterId: 'u-2',
      beneficiaryId: 'b-2',
      amountMinor: 250_000,
      sourceCurrency: 'USD',
      targetCurrency: 'USD',
    });

    now += 310_000; // p-old expired (660s > 600s), p-aging age=310s (>300s reminder)
    const notifier = {
      notifyPendingReview: vi.fn(async () => {}),
      notifyExpiredPreview: vi.fn().mockRejectedValueOnce(new Error('slack webhook timeout')),
    };

    const report = await runPaymentPreviewHitlSweep(engine, notifier, {
      nowMs: now,
      reminderAfterMs: 300_000,
    });

    expect(report.expiredCount).toBe(1);
    expect(report.scannedPending).toBe(1);
    expect(report.remindersSent).toBe(1);
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain('p-old');
  });
});
