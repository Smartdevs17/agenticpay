import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetChargebacksForTests } from '../services/chargebacks.js';
import {
  CHARGEBACK_SIGNATURE_HEADER,
  ChargebackProgressTracker,
  ChargebackRecordWebhookHandler,
  InMemoryChargebackProgressStore,
  type ChargebackRecordEvent,
} from './chargeback_record.js';

const SECRET = 'test-chargeback-webhook-secret-32chars!';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function signBody(body: string, timestamp: number, secret = SECRET): string {
  const sig = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

describe('ChargebackRecordWebhookHandler (#1735)', () => {
  beforeEach(() => {
    resetChargebacksForTests();
  });

  it('tracks resumable progress across started, step_recorded, out-of-order retry, and completed', async () => {
    let now = 1_700_000_000;
    const events: ChargebackRecordEvent[] = [];
    const store = new InMemoryChargebackProgressStore();
    const tracker = new ChargebackProgressTracker(store, {
      now: () => now,
      onEvent: (e) => events.push(e),
    });
    const handler = new ChargebackRecordWebhookHandler({
      secret: SECRET,
      tracker,
      now: () => now,
      onEvent: (e) => events.push(e),
    });

    const startBody = JSON.stringify({
      id: 'evt_start_1',
      type: 'chargeback.record.started',
      data: {
        recordId: 'rec_1',
        chargebackId: 'cb_seed_1',
        transactionId: 'tx_100',
        merchantId: 'm_1',
        processor: 'stripe',
        amount: 4200,
        currency: 'usd',
        reason: 'fraudulent',
        requiredEvidence: ['receipt', 'delivery_proof'],
      },
    });
    const startRes = await handler.handle(startBody, signBody(startBody, now));
    expect(startRes.status).toBe(200);
    expect(startRes.body.resumed).toBe(false);
    expect(startRes.body.checkpoint).toMatchObject({
      nextSequence: 1,
      collected: [],
      missing: ['receipt', 'delivery_proof'],
      ready: false,
    });

    // Out-of-order step 2 before step 1 is refused with checkpoint and NOT cached
    const oooBody = JSON.stringify({
      id: 'evt_step_2',
      type: 'chargeback.record.step_recorded',
      data: {
        recordId: 'rec_1',
        processor: 'stripe',
        sequence: 2,
        evidenceType: 'delivery_proof',
        fileHash: HASH_B,
        description: 'Signed courier delivery receipt',
      },
    });
    const oooRes = await handler.handle(oooBody, signBody(oooBody, now));
    expect(oooRes.status).toBe(409);
    expect(oooRes.body.error).toBe('OUT_OF_ORDER');
    expect(oooRes.body.checkpoint).toMatchObject({ nextSequence: 1 });

    // Record step 1
    const step1Body = JSON.stringify({
      id: 'evt_step_1',
      type: 'chargeback.record.step_recorded',
      data: {
        recordId: 'rec_1',
        processor: 'stripe',
        sequence: 1,
        evidenceType: 'receipt',
        fileHash: HASH_A,
        description: 'Customer order receipt',
      },
    });
    const step1Res = await handler.handle(step1Body, signBody(step1Body, now));
    expect(step1Res.status).toBe(200);
    expect(step1Res.body.checkpoint).toMatchObject({
      nextSequence: 2,
      collected: ['receipt'],
      missing: ['delivery_proof'],
      ready: false,
    });

    // Retry the previously out-of-order event 2; it now succeeds
    now += 10;
    const step2Res = await handler.handle(oooBody, signBody(oooBody, now));
    expect(step2Res.status).toBe(200);
    expect(step2Res.body.checkpoint).toMatchObject({
      nextSequence: 3,
      collected: ['receipt', 'delivery_proof'],
      missing: [],
      ready: true,
    });

    // Duplicate delivery returns duplicate: true
    const dupRes = await handler.handle(oooBody, signBody(oooBody, now));
    expect(dupRes.status).toBe(200);
    expect(dupRes.duplicate).toBe(true);

    // Complete chargeback record
    const completeBody = JSON.stringify({
      id: 'evt_complete_1',
      type: 'chargeback.record.completed',
      data: {
        recordId: 'rec_1',
        processor: 'stripe',
      },
    });
    const completeRes = await handler.handle(completeBody, signBody(completeBody, now));
    expect(completeRes.status).toBe(200);
    expect(completeRes.body.alreadySubmitted).toBe(false);
    expect(completeRes.body.checkpoint).toMatchObject({ status: 'submitted', ready: true });
    expect(events.some((e) => e.type === 'chargeback_record.completed')).toBe(true);
  });

  it('rejects invalid signatures and sensitive raw card fields', async () => {
    const now = 1_700_000_000;
    const handler = new ChargebackRecordWebhookHandler({
      secret: SECRET,
      now: () => now,
    });

    const badSig = await handler.handle('{}', `${CHARGEBACK_SIGNATURE_HEADER}=invalid`);
    expect(badSig.status).toBe(401);

    const sensitiveBody = JSON.stringify({
      id: 'evt_sensitive',
      type: 'chargeback.record.started',
      data: {
        recordId: 'rec_2',
        cardNumber: '4111111111111111',
      },
    });
    const sensitiveRes = await handler.handle(sensitiveBody, signBody(sensitiveBody, now));
    expect(sensitiveRes.status).toBe(422);
    expect(sensitiveRes.body.error).toBe('SENSITIVE_FIELD_FORBIDDEN');
  });
});
