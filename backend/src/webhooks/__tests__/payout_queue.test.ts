import { describe, expect, it, vi } from 'vitest';
import {
  CLOCK_SKEW_TOLERANCE_SECONDS,
  MAX_FUTURE_SCHEDULE_SECONDS,
  MAX_PAYOUT_AGE_SECONDS,
  PayoutQueueWebhookError,
  PayoutQueueWebhookHandler,
  canTransitionPayoutStatus,
  foldPayoutQueueSummary,
  isTerminalPayoutStatus,
  validatePayoutInput,
} from '../payout_queue.js';

const BASE_NOW = 1_750_000_000;

describe('payout_queue webhook module (shared no_std parity)', () => {
  it('matches canonical timing constants and transition rules', () => {
    expect(MAX_PAYOUT_AGE_SECONDS).toBe(86_400);
    expect(MAX_FUTURE_SCHEDULE_SECONDS).toBe(604_800);
    expect(CLOCK_SKEW_TOLERANCE_SECONDS).toBe(300);

    expect(canTransitionPayoutStatus('queued', 'processing')).toBe(true);
    expect(canTransitionPayoutStatus('queued', 'cancelled')).toBe(true);
    expect(canTransitionPayoutStatus('queued', 'expired')).toBe(true);
    expect(canTransitionPayoutStatus('queued', 'settled')).toBe(false);
    expect(canTransitionPayoutStatus('processing', 'settled')).toBe(true);
    expect(canTransitionPayoutStatus('processing', 'failed')).toBe(true);
    expect(canTransitionPayoutStatus('settled', 'failed')).toBe(false);

    expect(isTerminalPayoutStatus('queued')).toBe(false);
    expect(isTerminalPayoutStatus('processing')).toBe(false);
    expect(isTerminalPayoutStatus('settled')).toBe(true);
    expect(isTerminalPayoutStatus('failed')).toBe(true);
    expect(isTerminalPayoutStatus('expired')).toBe(true);
    expect(isTerminalPayoutStatus('cancelled')).toBe(true);
  });

  it('enforces validation boundaries for age, clock skew, future horizon, and fields', () => {
    // Exact boundary values succeed
    expect(
      validatePayoutInput(
        {
          id: 'pay_edge_age',
          batchId: 'batch_1',
          recipientId: 'rec_1',
          amount: 100,
          createdAt: BASE_NOW - MAX_PAYOUT_AGE_SECONDS,
          scheduledFor: BASE_NOW - CLOCK_SKEW_TOLERANCE_SECONDS,
        },
        BASE_NOW,
      ).status,
    ).toBe('queued');

    expect(
      validatePayoutInput(
        {
          id: 'pay_edge_future',
          batchId: 'batch_1',
          recipientId: 'rec_1',
          amount: 250,
          createdAt: BASE_NOW,
          scheduledFor: BASE_NOW + MAX_FUTURE_SCHEDULE_SECONDS,
        },
        BASE_NOW,
      ).amount,
    ).toBe(250);

    const invalidCases: Array<[Record<string, unknown>, string]> = [
      [{ id: ' ', batchId: 'b', recipientId: 'r', amount: 10, createdAt: BASE_NOW, scheduledFor: BASE_NOW }, 'EMPTY_ID'],
      [{ id: 'p', batchId: '', recipientId: 'r', amount: 10, createdAt: BASE_NOW, scheduledFor: BASE_NOW }, 'EMPTY_BATCH_ID'],
      [{ id: 'p', batchId: 'b', recipientId: '', amount: 10, createdAt: BASE_NOW, scheduledFor: BASE_NOW }, 'EMPTY_RECIPIENT_ID'],
      [{ id: 'p', batchId: 'b', recipientId: 'r', amount: 0, createdAt: BASE_NOW, scheduledFor: BASE_NOW }, 'NON_POSITIVE_AMOUNT'],
      [{ id: 'p', batchId: 'b', recipientId: 'r', amount: -5, createdAt: BASE_NOW, scheduledFor: BASE_NOW }, 'NON_POSITIVE_AMOUNT'],
      [{ id: 'p', batchId: 'b', recipientId: 'r', amount: 10, createdAt: -1, scheduledFor: BASE_NOW }, 'INVALID_CREATED_AT'],
      [{ id: 'p', batchId: 'b', recipientId: 'r', amount: 10, createdAt: BASE_NOW, scheduledFor: 'bad' }, 'INVALID_SCHEDULED_FOR'],
      [
        {
          id: 'p_stale',
          batchId: 'b',
          recipientId: 'r',
          amount: 10,
          createdAt: BASE_NOW - MAX_PAYOUT_AGE_SECONDS - 1,
          scheduledFor: BASE_NOW,
        },
        'STALE_PAYOUT',
      ],
      [
        {
          id: 'p_past',
          batchId: 'b',
          recipientId: 'r',
          amount: 10,
          createdAt: BASE_NOW,
          scheduledFor: BASE_NOW - CLOCK_SKEW_TOLERANCE_SECONDS - 1,
        },
        'SCHEDULED_IN_PAST',
      ],
      [
        {
          id: 'p_far',
          batchId: 'b',
          recipientId: 'r',
          amount: 10,
          createdAt: BASE_NOW,
          scheduledFor: BASE_NOW + MAX_FUTURE_SCHEDULE_SECONDS + 1,
        },
        'SCHEDULED_TOO_FAR_IN_FUTURE',
      ],
    ];

    for (const [payload, expectedCode] of invalidCases) {
      try {
        validatePayoutInput(payload, BASE_NOW);
        expect.unreachable(`Expected error ${expectedCode}`);
      } catch (err) {
        expect(err).toBeInstanceOf(PayoutQueueWebhookError);
        expect((err as PayoutQueueWebhookError).code).toBe(expectedCode);
      }
    }
  });

  it('handles full webhook lifecycle, idempotent replays, expiration, folding, and observability hooks', () => {
    const onMetric = vi.fn();
    const onTraceSpan = vi.fn();
    const onAuditEvent = vi.fn();

    const handler = new PayoutQueueWebhookHandler({
      capacity: 4,
      hooks: { onMetric, onTraceSpan, onAuditEvent },
    });

    const enqueueEvt = {
      eventId: 'evt_1',
      type: 'payout.enqueued' as const,
      occurredAt: BASE_NOW,
      payout: {
        id: 'pay_1',
        batchId: 'batch_001',
        recipientId: 'stellar_rec_1',
        amount: 1_000,
        createdAt: BASE_NOW - 60,
        scheduledFor: BASE_NOW,
      },
    };

    const first = handler.handleWebhookEvent(enqueueEvt, BASE_NOW);
    expect(first.outcome).toBe('applied');
    expect(first.payout.status).toBe('queued');

    // Replaying the same eventId is idempotent
    const replay = handler.handleWebhookEvent(enqueueEvt, BASE_NOW);
    expect(replay.outcome).toBe('duplicate');
    expect(replay.payout.id).toBe('pay_1');

    // Enqueue a second future payout
    handler.handleWebhookEvent(
      {
        eventId: 'evt_2',
        type: 'payout.enqueued',
        occurredAt: BASE_NOW,
        payout: {
          id: 'pay_2',
          batchId: 'batch_001',
          recipientId: 'stellar_rec_2',
          amount: 2_500,
          createdAt: BASE_NOW - 30,
          scheduledFor: BASE_NOW + 3_600,
        },
      },
      BASE_NOW,
    );

    // Invalid jump queued -> settled is rejected
    expect(() =>
      handler.handleWebhookEvent(
        { eventId: 'evt_bad', type: 'payout.settled', occurredAt: BASE_NOW, payout: { id: 'pay_1' } },
        BASE_NOW,
      ),
    ).toThrowError(PayoutQueueWebhookError);

    // Claim ready payouts moves pay_1 to processing, leaving pay_2 queued
    const claimed = handler.claimReadyPayouts(BASE_NOW);
    expect(claimed.map((p) => p.id)).toEqual(['pay_1']);

    // Settle pay_1 via webhook
    const settled = handler.handleWebhookEvent(
      { eventId: 'evt_3', type: 'payout.settled', occurredAt: BASE_NOW + 5, payout: { id: 'pay_1' } },
      BASE_NOW + 5,
    );
    expect(settled.previousStatus).toBe('processing');
    expect(settled.payout.status).toBe('settled');

    // Advance clock past 24h so pay_2 expires
    const expiredAt = BASE_NOW + MAX_PAYOUT_AGE_SECONDS + 100;
    expect(handler.expireStalePayouts(expiredAt)).toEqual(['pay_2']);

    const summary = handler.foldSummary(expiredAt);
    expect(summary).toEqual({
      totalCount: 2,
      queuedCount: 0,
      processingCount: 0,
      settledCount: 1,
      failedCount: 0,
      expiredCount: 1,
      cancelledCount: 0,
      readyCount: 0,
      staleQueuedCount: 0,
      totalAmount: 3_500,
      queuedAmount: 0,
      settledAmount: 1_000,
    });

    const telemetry = handler.getTelemetry();
    expect(telemetry.enqueued).toBe(2);
    expect(telemetry.duplicates).toBe(1);
    expect(telemetry.rejected).toBe(1);
    expect(telemetry.expired).toBe(1);
    expect(telemetry.folded).toBe(1);

    expect(onTraceSpan).toHaveBeenCalled();
    expect(onMetric).toHaveBeenCalled();
    expect(onAuditEvent).toHaveBeenCalledWith(
      'payout.settled',
      expect.objectContaining({ payoutId: 'pay_1', from: 'processing', to: 'settled' }),
    );
  });

  it('enforces capacity limits and standalone foldPayoutQueueSummary parity', () => {
    const handler = new PayoutQueueWebhookHandler({ capacity: 1 });
    handler.handleWebhookEvent(
      {
        eventId: 'evt_cap_1',
        type: 'payout.enqueued',
        occurredAt: BASE_NOW,
        payout: {
          id: 'pay_cap_1',
          batchId: 'b',
          recipientId: 'r',
          amount: 500,
          createdAt: BASE_NOW,
          scheduledFor: BASE_NOW,
        },
      },
      BASE_NOW,
    );

    expect(() =>
      handler.handleWebhookEvent(
        {
          eventId: 'evt_cap_2',
          type: 'payout.enqueued',
          occurredAt: BASE_NOW,
          payout: {
            id: 'pay_cap_2',
            batchId: 'b',
            recipientId: 'r',
            amount: 500,
            createdAt: BASE_NOW,
            scheduledFor: BASE_NOW,
          },
        },
        BASE_NOW,
      ),
    ).toThrowError(/capacity/i);

    const folded = foldPayoutQueueSummary(
      [
        {
          id: 'p_ready',
          batchId: 'b',
          recipientId: 'r',
          amount: 400,
          createdAt: BASE_NOW - 10,
          scheduledFor: BASE_NOW,
          status: 'queued',
        },
        {
          id: 'p_stale',
          batchId: 'b',
          recipientId: 'r',
          amount: 600,
          createdAt: BASE_NOW - MAX_PAYOUT_AGE_SECONDS - 10,
          scheduledFor: BASE_NOW,
          status: 'queued',
        },
      ],
      BASE_NOW,
    );

    expect(folded.readyCount).toBe(1);
    expect(folded.staleQueuedCount).toBe(1);
    expect(folded.queuedAmount).toBe(1_000);
  });
});
