import { describe, expect, it } from 'vitest';
import { RefundWorkflowRepository } from '../../../prisma/refund_workflow/index.js';
import {
  MAX_REFUND_WORKFLOW_BODY_BYTES,
  parseRefundWorkflowSecrets,
  RefundWorkflowWebhookReceiver,
  signRefundWorkflowPayload,
  verifyRefundWorkflowSignature,
} from '../refund_workflow.js';

const SECRET_NEW = 'r'.repeat(40);
const SECRET_OLD = 'o'.repeat(40);
const NOW = 1_800_000_000_000;
const NOW_SECONDS = Math.floor(NOW / 1000);

let seq = 1;
function makeDelivery(
  type: string,
  data: Record<string, unknown>,
  options: { id?: string; secret?: string; timestamp?: number } = {},
) {
  const payload = JSON.stringify({ id: options.id ?? `evt_ref_${seq++}`, type, data });
  const signature = signRefundWorkflowPayload(
    options.secret ?? SECRET_NEW,
    payload,
    options.timestamp ?? NOW_SECONDS,
  );
  return { payload, signature };
}

function setup() {
  const logs: string[] = [];
  const repository = new RefundWorkflowRepository({ now: () => NOW_SECONDS });
  const receiver = new RefundWorkflowWebhookReceiver({
    secrets: [SECRET_NEW, SECRET_OLD],
    repository,
    now: () => NOW,
    log: (line) => logs.push(line),
  });
  return { receiver, repository, logs };
}

describe('refund workflow webhook receiver (#1716)', () => {
  it('processes signed refund lifecycle end-to-end and replays duplicate events', async () => {
    const { receiver, repository, logs } = setup();

    const req = makeDelivery(
      'refund.requested',
      {
        refundId: 'ref_wh_1',
        paymentId: 'pay_wh_1',
        merchantId: 'merch_wh_1',
        idempotencyKey: 'idem_wh_1',
        amountMinor: '2500',
        currency: 'USD',
        reason: 'damaged_goods',
        paymentAmountMinor: '10000',
      },
      { id: 'evt_req_1' },
    );

    const created = await receiver.handle(req.payload, req.signature);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ refundId: 'ref_wh_1', status: 'requested' });

    // Replay same event id -> duplicate: true
    const replay = await receiver.handle(req.payload, req.signature);
    expect(replay).toMatchObject({ status: 201, duplicate: true });
    expect(receiver.metrics.duplicates).toBe(1);

    // Transition using rotated previous secret
    const approved = makeDelivery(
      'refund.approved',
      { refundId: 'ref_wh_1', actor: 'ops_reviewer' },
      { secret: SECRET_OLD },
    );
    expect((await receiver.handle(approved.payload, approved.signature)).status).toBe(200);

    const processing = makeDelivery('refund.processing', {
      refundId: 'ref_wh_1',
      actor: 'psp_adapter',
      providerRef: 'psp_12345',
    });
    expect((await receiver.handle(processing.payload, processing.signature)).status).toBe(200);

    const succeeded = makeDelivery('refund.succeeded', {
      refundId: 'ref_wh_1',
      actor: 'psp_adapter',
      providerRef: 'psp_12345',
    });
    const finalRes = await receiver.handle(succeeded.payload, succeeded.signature);
    expect(finalRes.status).toBe(200);
    expect(finalRes.body.data).toMatchObject({
      refundId: 'ref_wh_1',
      status: 'succeeded',
      providerRef: 'psp_12345',
      settledAt: NOW_SECONDS,
    });

    const audit = await repository.getAuditTrail('ref_wh_1');
    expect(audit).toHaveLength(4);
    expect(receiver.metrics.applied['refund.requested']).toBe(1);
    expect(receiver.metrics.applied['refund.succeeded']).toBe(1);
    expect(logs.some((line) => line.includes('refund_workflow.applied'))).toBe(true);
  });

  it('rejects over-refunds, idempotency conflicts, and illegal state transitions with 409', async () => {
    const { receiver } = setup();

    const first = makeDelivery('refund.requested', {
      refundId: 'ref_cap_1',
      paymentId: 'pay_cap_1',
      merchantId: 'merch_cap_1',
      idempotencyKey: 'idem_cap_1',
      amountMinor: '8000',
      currency: 'USD',
      reason: 'partial_refund',
      paymentAmountMinor: '10000',
    });
    expect((await receiver.handle(first.payload, first.signature)).status).toBe(201);

    // Different payload on same idempotencyKey -> 409 IDEMPOTENCY_CONFLICT
    const conflict = makeDelivery('refund.requested', {
      refundId: 'ref_cap_1',
      paymentId: 'pay_cap_1',
      merchantId: 'merch_cap_1',
      idempotencyKey: 'idem_cap_1',
      amountMinor: '9000',
      currency: 'USD',
      reason: 'partial_refund',
    });
    expect(await receiver.handle(conflict.payload, conflict.signature)).toMatchObject({
      status: 409,
      body: { error: { code: 'IDEMPOTENCY_CONFLICT' } },
    });

    // Exceeds remaining refundable balance (2000) -> 409 EXCEEDS_PAYMENT_AMOUNT
    const over = makeDelivery('refund.requested', {
      refundId: 'ref_cap_2',
      paymentId: 'pay_cap_1',
      merchantId: 'merch_cap_1',
      idempotencyKey: 'idem_cap_2',
      amountMinor: '3000',
      currency: 'USD',
      reason: 'second_refund',
      paymentAmountMinor: '10000',
    });
    expect(await receiver.handle(over.payload, over.signature)).toMatchObject({
      status: 409,
      body: { error: { code: 'EXCEEDS_PAYMENT_AMOUNT' } },
    });

    // Illegal jump requested -> succeeded -> 409 INVALID_TRANSITION
    const badTransition = makeDelivery('refund.succeeded', {
      refundId: 'ref_cap_1',
      actor: 'psp',
    });
    expect(await receiver.handle(badTransition.payload, badTransition.signature)).toMatchObject({
      status: 409,
      body: { error: { code: 'INVALID_TRANSITION' } },
    });
  });

  it('rejects bad/stale signatures, unconfigured secrets, oversized bodies, and malformed events', async () => {
    const { receiver } = setup();

    const badSig = makeDelivery('refund.cancelled', { refundId: 'ref_x' }, { secret: 'x'.repeat(40) });
    expect((await receiver.handle(badSig.payload, badSig.signature)).status).toBe(401);

    const stale = makeDelivery(
      'refund.cancelled',
      { refundId: 'ref_x' },
      { timestamp: NOW_SECONDS - 1000 },
    );
    expect((await receiver.handle(stale.payload, stale.signature)).status).toBe(401);

    const huge = 'a'.repeat(MAX_REFUND_WORKFLOW_BODY_BYTES + 1);
    expect((await receiver.handle(huge, badSig.signature)).status).toBe(413);

    const missing = makeDelivery('refund.cancelled', { refundId: 'ref_does_not_exist' });
    expect(await receiver.handle(missing.payload, missing.signature)).toMatchObject({
      status: 404,
      body: { error: { code: 'REFUND_NOT_FOUND' } },
    });

    const malformed = makeDelivery('refund.requested', { refundId: 'ref_bad_payload' });
    expect(await receiver.handle(malformed.payload, malformed.signature)).toMatchObject({
      status: 422,
      body: { error: { code: 'INVALID_EVENT' } },
    });

    const unknownType = makeDelivery('refund.unknown', { refundId: 'ref_x' });
    expect(await receiver.handle(unknownType.payload, unknownType.signature)).toMatchObject({
      status: 400,
      body: { error: { code: 'INVALID_EVENT', reason: 'unknown_type' } },
    });

    const unconfigured = new RefundWorkflowWebhookReceiver({ secrets: [], now: () => NOW, log: () => {} });
    expect((await unconfigured.handle(missing.payload, missing.signature)).status).toBe(503);
    expect(parseRefundWorkflowSecrets('short, ' + SECRET_NEW)).toEqual([SECRET_NEW]);
    expect(verifyRefundWorkflowSignature(missing.signature, missing.payload, [SECRET_NEW], NOW_SECONDS).ok).toBe(true);
  });
});
