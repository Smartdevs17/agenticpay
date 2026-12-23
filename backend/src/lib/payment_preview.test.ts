import { describe, expect, it } from 'vitest';
import {
  InMemoryPaymentPreviewStore,
  PaymentPreviewService,
  type PaymentPreviewEvent,
} from './payment_preview.js';

const SECRET = 'payment-preview-signing-secret-32chars!';

describe('PaymentPreviewService (#1741)', () => {
  it('creates, verifies, appends signed audit entries, and rejects expired or tampered previews', async () => {
    let now = 1_700_000_000;
    const events: PaymentPreviewEvent[] = [];
    const store = new InMemoryPaymentPreviewStore();
    const service = new PaymentPreviewService({
      signingSecret: SECRET,
      store,
      now: () => now,
      onEvent: (e) => events.push(e),
    });

    const created = await service.createPreview({
      previewId: 'prev_100',
      batchId: 'batch_100',
      currency: 'usd',
      actor: 'ops_user',
      createdAt: now,
      expiresAt: now + 600,
      items: [{ itemId: 'p_1', recipientId: 'rec_1', grossAmountMinor: 10000, feeMinor: 250 }],
    });

    expect(await service.verifyPreview(created)).toEqual({ ok: true });

    now += 60;
    const approved = await service.appendAudit('prev_100', {
      action: 'preview_approved',
      actor: 'approver_1',
    });
    expect(approved.manifest.auditTrail).toHaveLength(2);
    expect(await service.verifyPreview(approved)).toEqual({ ok: true });

    // Tampered signature rejected
    const badSig = await service.verifyPreview({
      ...approved,
      signature: 'f'.repeat(64),
    });
    expect(badSig).toMatchObject({ ok: false, code: 'INVALID_SIGNATURE' });

    // Expired preview rejected
    now += 1000;
    const expired = await service.verifyPreview(approved);
    expect(expired).toMatchObject({ ok: false, code: 'PREVIEW_EXPIRED' });
    expect(events.some((e) => e.type === 'payment_preview.audit_appended')).toBe(true);
  });
});
