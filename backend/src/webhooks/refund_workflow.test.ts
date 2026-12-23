import { describe, expect, it, vi } from 'vitest';
import { RefundWorkflowRepository } from '../../prisma/refund_workflow/index';
import { PublicApiRefundService, type RefundWebhookEvent } from './refund_workflow';

describe('backend/src/webhooks/refund_workflow PublicApiRefundService (#1716)', () => {
  it('emits lifecycle webhooks on new refunds and transitions, suppressing duplicates on replay', async () => {
    let now = 1_700_000_000_000;
    const published: RefundWebhookEvent[] = [];
    const repo = new RefundWorkflowRepository({
      payments: [{ paymentId: 'pay-9', tenantId: 't-9', currency: 'EUR', capturedMinor: 50_000, refundable: true }],
      clock: () => now,
    });
    const service = new PublicApiRefundService(repo, {
      publish: vi.fn(async (ev) => {
        published.push(ev);
      }),
    });

    await service.requestRefund({
      refundId: 'ref-9',
      idempotencyKey: 'idem-9',
      paymentId: 'pay-9',
      tenantId: 't-9',
      amountMinor: 20_000,
      reason: 'service_issue',
    });
    // Replayed request should not emit a duplicate webhook
    await service.requestRefund({
      refundId: 'ref-9',
      idempotencyKey: 'idem-9',
      paymentId: 'pay-9',
      tenantId: 't-9',
      amountMinor: 20_000,
      reason: 'service_issue',
    });

    now += 2_000;
    await service.updateRefundStatus('ref-9', 'processing');
    now += 3_000;
    await service.updateRefundStatus('ref-9', 'succeeded');

    expect(published.map((e) => e.type)).toEqual([
      'refund.requested',
      'refund.processing',
      'refund.succeeded',
    ]);
    expect(published[2].data.amountMinor).toBe(20_000);
  });
});
