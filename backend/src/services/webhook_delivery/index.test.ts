import { describe, expect, it, vi } from 'vitest';
import * as contract from '../../../../packages/payment-types/webhook_delivery.js';
import {
  MAX_PAYLOAD_BYTES,
  MAX_REVIEW_NOTE_LENGTH,
  WEBHOOK_DELIVERY_STATUSES,
  createWebhookDeliveryEvents,
  createWebhookReviewGate,
  type WebhookTransport,
} from './index.js';

const AUTHOR = { tenantId: 't1', actorId: 'author' };
const REVIEWER = { tenantId: 't1', actorId: 'reviewer' };
const INPUT = { deliveryId: 'd1', endpointId: 'e1', eventType: 'payment.refunded', payload: { id: 'p1' } };

function setup(transport: WebhookTransport = async () => ({ ok: true, statusCode: 200 })) {
  const clock = { now: 1_000 };
  const send = vi.fn(transport);
  const events = createWebhookDeliveryEvents(() => {});
  const gate = createWebhookReviewGate({
    policy: { reviewEventTypes: ['payment.refunded'], reviewAmountMinor: 10_000, reviewTtlMs: 60_000 },
    transport: send,
    events,
    now: () => clock.now,
  });
  return { gate, send, events, clock };
}

describe('webhook review gate', () => {
  it('sends a delivery that needs no review', async () => {
    const { gate, send } = setup();
    const record = await gate.submit({ ...INPUT, eventType: 'payment.created', amountMinor: 9_999 }, AUTHOR);
    expect(record).toMatchObject({ status: 'delivered', attempts: 1, holdReasons: [] });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('holds by event type, amount or request, then sends on approval', async () => {
    const { gate, send, events } = setup();
    const held = await gate.submit({ ...INPUT, amountMinor: 10_000, requireReview: true }, AUTHOR);
    expect(held).toMatchObject({ status: 'pending_review', holdReasons: ['event_type', 'amount', 'requested'] });
    expect(send).not.toHaveBeenCalled();
    expect(await gate.listPending(REVIEWER)).toHaveLength(1);

    const sent = await gate.review('d1', { decision: 'approve', note: 'checked' }, REVIEWER);
    expect(sent).toMatchObject({ status: 'delivered', reviewedBy: 'reviewer', reviewNote: 'checked' });
    expect(events.snapshot()).toMatchObject({
      'webhook_delivery.held': 1,
      'webhook_delivery.approved': 1,
      'webhook_delivery.delivered': 1,
    });
  });

  it('never sends a rejected delivery', async () => {
    const { gate, send } = setup();
    await gate.submit(INPUT, AUTHOR);
    expect((await gate.review('d1', { decision: 'reject' }, REVIEWER)).status).toBe('rejected');
    await expect(gate.review('d1', { decision: 'approve' }, REVIEWER)).rejects.toMatchObject({
      code: 'NOT_PENDING_REVIEW',
    });
    await expect(gate.retry('d1', REVIEWER)).rejects.toMatchObject({ code: 'NOT_RETRYABLE' });
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses self review, other tenants and bad requests', async () => {
    const { gate, send } = setup();
    await gate.submit(INPUT, AUTHOR);
    await expect(gate.review('d1', { decision: 'approve' }, AUTHOR)).rejects.toMatchObject({ code: 'SELF_REVIEW' });
    await expect(
      gate.review('d1', { decision: 'approve' }, { tenantId: 't2', actorId: 'reviewer' }),
    ).rejects.toMatchObject({ code: 'DELIVERY_NOT_FOUND' });
    await expect(
      gate.review('d1', { decision: 'approve', note: 'x'.repeat(MAX_REVIEW_NOTE_LENGTH + 1) }, REVIEWER),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(gate.submit({ ...INPUT, deliveryId: 'bad id' }, AUTHOR)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(
      gate.submit({ ...INPUT, deliveryId: 'd2', payload: { big: 'x'.repeat(MAX_PAYLOAD_BYTES) } }, AUTHOR),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(send).not.toHaveBeenCalled();
  });

  it('expires stale reviews', async () => {
    const { gate, clock, send } = setup();
    await gate.submit(INPUT, AUTHOR);
    await gate.submit({ ...INPUT, deliveryId: 'd2' }, AUTHOR);
    clock.now += 60_000;
    await expect(gate.review('d1', { decision: 'approve' }, REVIEWER)).rejects.toMatchObject({
      code: 'REVIEW_EXPIRED',
    });
    expect(await gate.listPending(REVIEWER)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends once when two reviewers approve together', async () => {
    const { gate, send } = setup();
    await gate.submit(INPUT, AUTHOR);
    const results = await Promise.allSettled([
      gate.review('d1', { decision: 'approve' }, REVIEWER),
      gate.review('d1', { decision: 'approve' }, { tenantId: 't1', actorId: 'other' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('is idempotent on resubmission and rejects a reused id', async () => {
    const { gate, send } = setup();
    const input = { ...INPUT, eventType: 'payment.created' };
    await gate.submit(input, AUTHOR);
    expect((await gate.submit(input, AUTHOR)).status).toBe('delivered');
    await expect(gate.submit({ ...input, payload: { id: 'p2' } }, AUTHOR)).rejects.toMatchObject({
      code: 'DELIVERY_CONFLICT',
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('records transport failures and allows a retry', async () => {
    let calls = 0;
    const { gate } = setup(async () => {
      calls += 1;
      if (calls === 1) throw new Error('network');
      if (calls === 2) return { ok: false, statusCode: 503 };
      return { ok: true, statusCode: 200 };
    });
    await gate.submit(INPUT, AUTHOR);
    expect((await gate.review('d1', { decision: 'approve' }, REVIEWER)).status).toBe('failed');
    expect(await gate.retry('d1', REVIEWER)).toMatchObject({ status: 'failed', lastStatusCode: 503 });
    expect(await gate.retry('d1', REVIEWER)).toMatchObject({ status: 'delivered', attempts: 3 });
  });
});

describe('shared webhook delivery contract', () => {
  it('matches the backend statuses', () => {
    expect(contract.WEBHOOK_DELIVERY_STATUSES).toEqual(WEBHOOK_DELIVERY_STATUSES);
    expect(contract.MAX_REVIEW_NOTE_LENGTH).toBe(MAX_REVIEW_NOTE_LENGTH);
  });

  it('parses review requests strictly', () => {
    expect(contract.parseWebhookReviewRequest({ decision: 'approve' })).toEqual({ decision: 'approve' });
    expect(contract.parseWebhookReviewRequest({ decision: 'reject', note: 'no' })).toEqual({
      decision: 'reject',
      note: 'no',
    });
    for (const bad of [null, [], {}, { decision: 'maybe' }, { decision: 'approve', extra: 1 }, { decision: 'approve', note: 5 }]) {
      expect(contract.parseWebhookReviewRequest(bad)).toBeNull();
    }
  });
});
