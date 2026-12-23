import { describe, expect, it } from 'vitest';
import { RefundWorkflowRepository, type RefundTelemetryEvent } from './index';

describe('backend/prisma/refund_workflow (#1716)', () => {
  it('supports idempotent partial refunds, enforces balance bounds, and releases failed amounts', () => {
    let now = 1_700_000_000_000;
    const events: RefundTelemetryEvent[] = [];
    const repo = new RefundWorkflowRepository({
      payments: [
        { paymentId: 'pay-1', tenantId: 't-1', currency: 'USD', capturedMinor: 100_000, refundable: true },
      ],
      clock: () => now,
      onTelemetry: (e) => events.push(e),
    });

    const first = repo.createRefund({
      refundId: 'ref-1',
      idempotencyKey: 'idem-1',
      paymentId: 'pay-1',
      tenantId: 't-1',
      amountMinor: 60_000,
      reason: 'requested_by_customer',
    });
    expect(first.replayed).toBe(false);
    expect(first.refund.status).toBe('requested');

    const replay = repo.createRefund({
      refundId: 'ref-1-dup',
      idempotencyKey: 'idem-1',
      paymentId: 'pay-1',
      tenantId: 't-1',
      amountMinor: 60_000,
      reason: 'requested_by_customer',
    });
    expect(replay.replayed).toBe(true);
    expect(replay.refund.refundId).toBe('ref-1');

    expect(() =>
      repo.createRefund({
        refundId: 'ref-over',
        idempotencyKey: 'idem-over',
        paymentId: 'pay-1',
        tenantId: 't-1',
        amountMinor: 50_000,
        reason: 'duplicate',
      }),
    ).toThrow(/exceeds remaining refundable balance 40000/);

    now += 1_000;
    repo.transitionRefund('ref-1', 'processing');
    repo.transitionRefund('ref-1', 'failed', 'bank_account_closed');

    // Failed refund releases balance back to full 100,000
    expect(repo.getCommittedRefundMinor('pay-1')).toBe(0);
    const retry = repo.createRefund({
      refundId: 'ref-2',
      idempotencyKey: 'idem-2',
      paymentId: 'pay-1',
      tenantId: 't-1',
      amountMinor: 100_000,
      reason: 'requested_by_customer',
    });
    expect(retry.refund.amountMinor).toBe(100_000);
    expect(() => repo.transitionRefund('ref-1', 'succeeded')).toThrow(/Invalid refund transition/);
    expect(events.some((e) => e.type === 'refund.replayed')).toBe(true);
  });
});
