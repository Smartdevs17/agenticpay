import { describe, expect, it } from 'vitest';
import {
  appendPaymentPreviewAudit,
  buildPaymentPreviewManifest,
  verifyPaymentPreviewManifest,
} from './index.js';

describe('contracts/batch_payout/payment_preview (#1741)', () => {
  it('builds deterministic preview manifest and verifies hash-chained audit trail', async () => {
    const manifest = await buildPaymentPreviewManifest({
      previewId: 'prev_1',
      batchId: 'batch_1',
      currency: 'usd',
      actor: 'user_ops_1',
      createdAt: 1_700_000_000,
      expiresAt: 1_700_003_600,
      items: [
        { itemId: 'item_b', recipientId: 'rec_2', grossAmountMinor: 5000, feeMinor: 150 },
        { itemId: 'item_a', recipientId: 'rec_1', grossAmountMinor: 3000, feeMinor: 100 },
      ],
    });

    expect(manifest.totals).toEqual({
      itemCount: 2,
      grossAmountMinor: 8000,
      feeMinor: 250,
      netAmountMinor: 7750,
    });
    expect(manifest.items.map((i) => i.itemId)).toEqual(['item_a', 'item_b']);
    expect(await verifyPaymentPreviewManifest(manifest)).toEqual({ valid: true });

    const approved = await appendPaymentPreviewAudit(manifest, {
      action: 'preview_approved',
      actor: 'reviewer_1',
      timestamp: 1_700_000_100,
    });
    expect(approved.auditTrail).toHaveLength(2);
    expect(await verifyPaymentPreviewManifest(approved)).toEqual({ valid: true });

    const tampered = {
      ...approved,
      totals: { ...approved.totals, netAmountMinor: 999999 },
    };
    const res = await verifyPaymentPreviewManifest(tampered);
    expect(res.valid).toBe(false);
  });
});
