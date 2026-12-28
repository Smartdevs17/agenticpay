import { describe, expect, it } from 'vitest';
import {
  canTransitionRefundStatus,
  InMemoryRefundWorkflowStore,
  RefundWorkflowError,
  RefundWorkflowRepository,
  type RefundWorkflowEvent,
} from './index.js';

describe('RefundWorkflowRepository (#1716)', () => {
  it('runs the full refund lifecycle and records an append-only audit trail', async () => {
    let now = 1_800_000_000;
    const events: RefundWorkflowEvent[] = [];
    const repo = new RefundWorkflowRepository({
      store: new InMemoryRefundWorkflowStore(),
      now: () => now,
      onEvent: (event) => events.push(event),
    });

    const created = await repo.createRefund({
      refundId: 'ref_100',
      paymentId: 'pay_100',
      merchantId: 'merch_1',
      idempotencyKey: 'idem_100',
      amountMinor: '4500',
      currency: 'USD',
      reason: 'customer_requested',
      paymentAmountMinor: '10000',
      actor: 'api_key_live',
    });

    expect(created.duplicate).toBe(false);
    expect(created.record.status).toBe('requested');

    now += 30;
    const approved = await repo.transitionRefund({
      refundId: 'ref_100',
      toStatus: 'approved',
      actor: 'reviewer_alice',
      reason: 'verified order return',
    });
    expect(approved.status).toBe('approved');
    expect(approved.approvedBy).toBe('reviewer_alice');
    expect(approved.approvedAt).toBe(1_800_000_030);

    now += 45;
    const processing = await repo.transitionRefund({
      refundId: 'ref_100',
      toStatus: 'processing',
      actor: 'psp_worker',
      providerRef: 'psp_ref_999',
    });
    expect(processing.status).toBe('processing');
    expect(processing.providerRef).toBe('psp_ref_999');

    now += 60;
    const succeeded = await repo.transitionRefund({
      refundId: 'ref_100',
      toStatus: 'succeeded',
      actor: 'psp_webhook',
      providerRef: 'psp_ref_999',
    });
    expect(succeeded.status).toBe('succeeded');
    expect(succeeded.settledAt).toBe(1_800_000_135);

    const audit = await repo.getAuditTrail('ref_100');
    expect(audit.map((entry) => `${entry.fromStatus ?? 'none'}->${entry.toStatus}`)).toEqual([
      'none->requested',
      'requested->approved',
      'approved->processing',
      'processing->succeeded',
    ]);
    expect(events.map((e) => e.type)).toEqual([
      'refund_workflow.created',
      'refund_workflow.transitioned',
      'refund_workflow.transitioned',
      'refund_workflow.transitioned',
    ]);
  });

  it('enforces idempotency keys and rejects payload conflicts', async () => {
    const repo = new RefundWorkflowRepository({ now: () => 1_800_000_000 });
    const base = {
      refundId: 'ref_200',
      paymentId: 'pay_200',
      merchantId: 'merch_2',
      idempotencyKey: 'idem_200',
      amountMinor: '2500',
      currency: 'EUR',
      reason: 'duplicate_charge',
    };

    const first = await repo.createRefund(base);
    expect(first.duplicate).toBe(false);

    const replay = await repo.createRefund(base);
    expect(replay.duplicate).toBe(true);
    expect(replay.record.refundId).toBe('ref_200');

    await expect(
      repo.createRefund({ ...base, amountMinor: '3000' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('prevents over-refunding across partial refunds and releases capacity after cancellation or failure', async () => {
    const repo = new RefundWorkflowRepository({ now: () => 1_800_000_000 });

    await repo.createRefund({
      refundId: 'ref_301',
      paymentId: 'pay_300',
      merchantId: 'merch_3',
      idempotencyKey: 'idem_301',
      amountMinor: '6000',
      currency: 'USD',
      reason: 'partial_item_return',
      paymentAmountMinor: '10000',
    });

    expect(await repo.getRefundableRemainingMinor('pay_300', '10000')).toBe(4000n);

    await expect(
      repo.createRefund({
        refundId: 'ref_302',
        paymentId: 'pay_300',
        merchantId: 'merch_3',
        idempotencyKey: 'idem_302',
        amountMinor: '5000',
        currency: 'USD',
        reason: 'second_partial',
        paymentAmountMinor: '10000',
      }),
    ).rejects.toMatchObject({ code: 'EXCEEDS_PAYMENT_AMOUNT' });

    await repo.transitionRefund({
      refundId: 'ref_301',
      toStatus: 'cancelled',
      actor: 'merchant_ops',
      reason: 'customer kept item',
    });

    expect(await repo.getRefundableRemainingMinor('pay_300', '10000')).toBe(10000n);
    const second = await repo.createRefund({
      refundId: 'ref_302',
      paymentId: 'pay_300',
      merchantId: 'merch_3',
      idempotencyKey: 'idem_302',
      amountMinor: '5000',
      currency: 'USD',
      reason: 'second_partial',
      paymentAmountMinor: '10000',
    });
    expect(second.record.status).toBe('requested');
  });

  it('rejects illegal state transitions and invalid inputs', async () => {
    const repo = new RefundWorkflowRepository({ now: () => 1_800_000_000 });

    await expect(
      repo.createRefund({
        refundId: 'ref_bad',
        paymentId: 'pay_bad',
        merchantId: 'merch_bad',
        idempotencyKey: 'idem_bad',
        amountMinor: '0',
        currency: 'USD',
        reason: 'zero_not_allowed',
      }),
    ).rejects.toBeInstanceOf(RefundWorkflowError);

    await repo.createRefund({
      refundId: 'ref_400',
      paymentId: 'pay_400',
      merchantId: 'merch_4',
      idempotencyKey: 'idem_400',
      amountMinor: '1000',
      currency: 'USD',
      reason: 'test',
    });

    // Cannot jump straight from requested -> succeeded
    expect(canTransitionRefundStatus('requested', 'succeeded')).toBe(false);
    await expect(
      repo.transitionRefund({
        refundId: 'ref_400',
        toStatus: 'succeeded',
        actor: 'psp',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });

    await repo.transitionRefund({
      refundId: 'ref_400',
      toStatus: 'failed',
      actor: 'psp',
      failureCode: 'INSUFFICIENT_BALANCE',
      failureMessage: 'Settlement account below threshold',
    });

    // Terminal state cannot transition further
    await expect(
      repo.transitionRefund({
        refundId: 'ref_400',
        toStatus: 'processing',
        actor: 'psp',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
  });
});
