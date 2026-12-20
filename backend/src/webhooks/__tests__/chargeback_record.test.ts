import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CHARGEBACK_SIGNATURE_HEADER,
  ChargebackWebhookReceiver,
  signChargebackWebhookPayload,
} from '../chargeback_record.js';

const SECRET = 'cb-webhook-secret-key-at-least-32-characters-long';
const sha = (seed: string) => createHash('sha256').update(seed).digest('hex');

describe('ChargebackWebhookReceiver with resumable progress (#1735)', () => {
  it('completes a resumable open -> evidence steps -> submit -> resolve workflow', async () => {
    let now = 1_700_000_000;
    const logs: string[] = [];
    const receiver = new ChargebackWebhookReceiver({
      secrets: [SECRET],
      nowSeconds: () => now,
      log: (line) => logs.push(line),
    });

    const post = async (event: Record<string, unknown>) => {
      const raw = JSON.stringify(event);
      const sig = signChargebackWebhookPayload(SECRET, raw, now);
      return receiver.handle(raw, sig);
    };

    const opened = await post({
      id: 'evt_open_1',
      type: 'chargeback.opened',
      data: {
        chargebackId: 'cb_100',
        paymentId: 'pay_100',
        merchantId: 'merch_1',
        reasonCode: 'fraudulent',
        amountMinor: 12500,
        currency: 'USD',
        requiredEvidence: ['receipt', 'delivery_proof'],
      },
    });
    expect(opened.status).toBe(200);
    expect(opened.body.checkpoint).toMatchObject({
      chargebackId: 'cb_100',
      status: 'collecting',
      nextSequence: 1,
      missing: ['receipt', 'delivery_proof'],
      ready: false,
    });

    // Re-opening with identical identity resumes cleanly without error
    const reopened = await post({
      id: 'evt_open_retry',
      type: 'chargeback.opened',
      data: {
        chargebackId: 'cb_100',
        paymentId: 'pay_100',
        merchantId: 'merch_1',
        reasonCode: 'fraudulent',
        amountMinor: 12500,
        currency: 'USD',
        requiredEvidence: ['receipt', 'delivery_proof'],
      },
    });
    expect(reopened.status).toBe(200);
    expect(reopened.body.resumed).toBe(true);

    // Out-of-order step 2 before step 1 is refused with expectedSequence and NOT remembered
    const ooo = await post({
      id: 'evt_step_2',
      type: 'chargeback.evidence_attached',
      data: {
        chargebackId: 'cb_100',
        sequence: 2,
        evidenceType: 'delivery_proof',
        sha256: sha('delivery.pdf'),
      },
    });
    expect(ooo.status).toBe(409);
    expect(ooo.body.error).toMatchObject({ code: 'OUT_OF_ORDER', expectedSequence: 1 });

    // Submit while incomplete returns 422 with missing items
    const incomplete = await post({
      id: 'evt_submit_early',
      type: 'chargeback.submitted',
      data: { chargebackId: 'cb_100' },
    });
    expect(incomplete.status).toBe(422);
    expect(incomplete.body.error).toMatchObject({
      code: 'INCOMPLETE',
      missing: ['receipt', 'delivery_proof'],
    });

    // Attach step 1
    const step1 = await post({
      id: 'evt_step_1',
      type: 'chargeback.evidence_attached',
      data: {
        chargebackId: 'cb_100',
        sequence: 1,
        evidenceType: 'receipt',
        sha256: sha('receipt.pdf'),
      },
    });
    expect(step1.status).toBe(200);
    expect(step1.body.checkpoint).toMatchObject({
      nextSequence: 2,
      collected: ['receipt'],
      missing: ['delivery_proof'],
      ready: false,
    });

    // Re-send the previously out-of-order event id evt_step_2: now succeeds!
    const step2 = await post({
      id: 'evt_step_2',
      type: 'chargeback.evidence_attached',
      data: {
        chargebackId: 'cb_100',
        sequence: 2,
        evidenceType: 'delivery_proof',
        sha256: sha('delivery.pdf'),
      },
    });
    expect(step2.status).toBe(200);
    expect(step2.body.checkpoint).toMatchObject({
      nextSequence: 3,
      ready: true,
      missing: [],
    });

    // Duplicate webhook replay returns cached result with duplicate: true
    const dup = await post({
      id: 'evt_step_2',
      type: 'chargeback.evidence_attached',
      data: {
        chargebackId: 'cb_100',
        sequence: 2,
        evidenceType: 'delivery_proof',
        sha256: sha('delivery.pdf'),
      },
    });
    expect(dup.status).toBe(200);
    expect(dup.duplicate).toBe(true);

    // Submit and resolve
    const submitted = await post({
      id: 'evt_submit_ok',
      type: 'chargeback.submitted',
      data: { chargebackId: 'cb_100' },
    });
    expect(submitted.status).toBe(200);
    expect(submitted.body.checkpoint).toMatchObject({ status: 'submitted' });

    const resolved = await post({
      id: 'evt_resolve_ok',
      type: 'chargeback.resolved',
      data: { chargebackId: 'cb_100', outcome: 'won' },
    });
    expect(resolved.status).toBe(200);
    expect(resolved.body.checkpoint).toMatchObject({ status: 'won' });

    expect(receiver.metrics.applied['chargeback.opened']).toBe(2);
    expect(receiver.metrics.applied['chargeback.evidence_attached']).toBe(2);
    expect(receiver.metrics.duplicates).toBe(1);
    expect(logs.length).toBeGreaterThan(0);
    expect(CHARGEBACK_SIGNATURE_HEADER).toBe('x-chargeback-signature');
  });

  it('rejects bad signatures, stale timestamps, sensitive fields, expired windows, and step conflicts', async () => {
    let now = 1_700_000_000;
    const receiver = new ChargebackWebhookReceiver({
      secrets: [SECRET],
      nowSeconds: () => now,
      log: () => {},
    });

    const body = JSON.stringify({
      id: 'evt_bad_sig',
      type: 'chargeback.opened',
      data: {},
    });
    expect((await receiver.handle(body, 't=1700000000,v1=' + '0'.repeat(64))).status).toBe(401);
    expect(
      (await receiver.handle(body, signChargebackWebhookPayload(SECRET, body, now - 600))).status,
    ).toBe(401);

    const sensitiveBody = JSON.stringify({
      id: 'evt_pan',
      type: 'chargeback.opened',
      data: { chargebackId: 'cb_2', card_number: '4111111111111111' },
    });
    const sensitiveRes = await receiver.handle(
      sensitiveBody,
      signChargebackWebhookPayload(SECRET, sensitiveBody, now),
    );
    expect(sensitiveRes.status).toBe(422);
    expect(sensitiveRes.body.error).toMatchObject({ code: 'SENSITIVE_FIELD_REJECTED' });

    // Open with short resumable window and test step conflict + expiry
    const openBody = JSON.stringify({
      id: 'evt_open_exp',
      type: 'chargeback.opened',
      data: {
        chargebackId: 'cb_exp',
        paymentId: 'pay_exp',
        merchantId: 'merch_1',
        reasonCode: 'product_not_received',
        amountMinor: 5000,
        currency: 'USD',
        requiredEvidence: ['receipt', 'delivery_proof'],
        resumableUntil: now + 60,
      },
    });
    await receiver.handle(openBody, signChargebackWebhookPayload(SECRET, openBody, now));

    const step1Body = JSON.stringify({
      id: 'evt_s1',
      type: 'chargeback.evidence_attached',
      data: { chargebackId: 'cb_exp', sequence: 1, evidenceType: 'receipt', sha256: sha('a') },
    });
    await receiver.handle(step1Body, signChargebackWebhookPayload(SECRET, step1Body, now));

    const conflictBody = JSON.stringify({
      id: 'evt_s1_conflict',
      type: 'chargeback.evidence_attached',
      data: { chargebackId: 'cb_exp', sequence: 1, evidenceType: 'receipt', sha256: sha('different') },
    });
    const conflictRes = await receiver.handle(
      conflictBody,
      signChargebackWebhookPayload(SECRET, conflictBody, now),
    );
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error).toMatchObject({ code: 'STEP_CONFLICT' });

    now += 120; // past resumableUntil
    const expiredBody = JSON.stringify({
      id: 'evt_s2_expired',
      type: 'chargeback.evidence_attached',
      data: { chargebackId: 'cb_exp', sequence: 2, evidenceType: 'delivery_proof', sha256: sha('b') },
    });
    const expiredRes = await receiver.handle(
      expiredBody,
      signChargebackWebhookPayload(SECRET, expiredBody, now),
    );
    expect(expiredRes.status).toBe(410);
    expect(expiredRes.body.error).toMatchObject({ code: 'PROGRESS_EXPIRED' });
  });
});
