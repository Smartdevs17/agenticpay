import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ChargebackProgressTracker } from '../../../backend/src/webhooks/chargeback_record.js';
import {
  createChargebackPortalEvents,
  getChargebackCheckpoint,
  listChargebackRecords,
  resumeChargebackEvidence,
  submitChargebackRecord,
  type ChargebackPortalDeps,
  type PortalActor,
} from './index.js';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');

function makeDeps(actor: PortalActor | null): ChargebackPortalDeps {
  const tracker = new ChargebackProgressTracker({ nowSeconds: () => 1_700_000_000 });
  return {
    tracker,
    auth: { authenticate: async () => actor },
    events: createChargebackPortalEvents(() => {}),
    idempotency: new Map(),
  };
}

describe('developer-portal chargeback_record (#1735)', () => {
  it('lists paginated records, exposes resumable checkpoints, attaches evidence idempotently, and submits', async () => {
    const deps = makeDeps({ id: 'adm_1', role: 'admin', stepUpVerified: true });
    await deps.tracker.open({
      chargebackId: 'cb_1',
      paymentId: 'pay_1',
      merchantId: 'merch_a',
      reasonCode: 'fraudulent',
      amountMinor: 9000,
      currency: 'USD',
      requiredEvidence: ['receipt', 'delivery_proof'],
    });
    await deps.tracker.open({
      chargebackId: 'cb_2',
      paymentId: 'pay_2',
      merchantId: 'merch_a',
      reasonCode: 'duplicate',
      amountMinor: 4000,
      currency: 'USD',
      requiredEvidence: ['receipt'],
    });

    // Page 1
    const page1Res = await listChargebackRecords(
      new Request('https://portal.local/api/chargeback-records?merchantId=merch_a&limit=1', {
        headers: { 'x-trace-id': 'tr_1' },
      }),
      deps,
    );
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as { items: Array<{ chargebackId: string }>; nextCursor: string | null; total: number };
    expect(page1.items).toHaveLength(1);
    expect(page1.total).toBe(2);
    expect(page1.nextCursor).toBeTruthy();

    // Page 2 using resumable cursor
    const page2Res = await listChargebackRecords(
      new Request(`https://portal.local/api/chargeback-records?merchantId=merch_a&limit=1&cursor=${page1.nextCursor}`),
      deps,
    );
    const page2 = (await page2Res.json()) as { items: Array<{ chargebackId: string }>; nextCursor: string | null };
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.chargebackId).not.toBe(page1.items[0]?.chargebackId);
    expect(page2.nextCursor).toBeNull();

    // Inspect checkpoint before attaching evidence
    const cp1 = await getChargebackCheckpoint(new Request('https://portal.local/api/chargeback-records/cb_1/checkpoint'), 'cb_1', deps);
    expect(cp1.status).toBe(200);
    expect(await cp1.json()).toMatchObject({
      chargebackId: 'cb_1',
      checkpoint: { nextSequence: 1, missing: ['receipt', 'delivery_proof'], ready: false },
    });

    // Attach step 1 with Idempotency-Key
    const step1Body = JSON.stringify({ sequence: 1, evidenceType: 'receipt', sha256: sha('r1'), label: 'Invoice PDF' });
    const s1 = await resumeChargebackEvidence(
      new Request('https://portal.local/api/chargeback-records/cb_1/evidence', {
        method: 'POST',
        headers: { 'idempotency-key': 'idem-step-1-key' },
        body: step1Body,
      }),
      'cb_1',
      deps,
    );
    expect(s1.status).toBe(200);
    expect(await s1.json()).toMatchObject({ checkpoint: { nextSequence: 2, missing: ['delivery_proof'], ready: false } });

    // Replaying same key + body returns replayed: true
    const s1Replay = await resumeChargebackEvidence(
      new Request('https://portal.local/api/chargeback-records/cb_1/evidence', {
        method: 'POST',
        headers: { 'idempotency-key': 'idem-step-1-key' },
        body: step1Body,
      }),
      'cb_1',
      deps,
    );
    expect(s1Replay.status).toBe(200);
    expect(await s1Replay.json()).toMatchObject({ replayed: true });

    // Reusing same key with different body returns 409 IDEMPOTENCY_CONFLICT
    const s1Conflict = await resumeChargebackEvidence(
      new Request('https://portal.local/api/chargeback-records/cb_1/evidence', {
        method: 'POST',
        headers: { 'idempotency-key': 'idem-step-1-key' },
        body: JSON.stringify({ sequence: 2, evidenceType: 'delivery_proof', sha256: sha('d1') }),
      }),
      'cb_1',
      deps,
    );
    expect(s1Conflict.status).toBe(409);

    // Attach step 2 and submit
    const s2 = await resumeChargebackEvidence(
      new Request('https://portal.local/api/chargeback-records/cb_1/evidence', {
        method: 'POST',
        headers: { 'idempotency-key': 'idem-step-2-key' },
        body: JSON.stringify({ sequence: 2, evidenceType: 'delivery_proof', sha256: sha('d1') }),
      }),
      'cb_1',
      deps,
    );
    expect(s2.status).toBe(200);
    expect(await s2.json()).toMatchObject({ checkpoint: { nextSequence: 3, ready: true, missing: [] } });

    const sub = await submitChargebackRecord(
      new Request('https://portal.local/api/chargeback-records/cb_1/submit', { method: 'POST' }),
      'cb_1',
      deps,
    );
    expect(sub.status).toBe(200);
    expect(await sub.json()).toMatchObject({ checkpoint: { status: 'submitted' } });
    expect(deps.events?.snapshot()['chargeback_portal.submitted']).toBe(1);
  });

  it('enforces authentication, admin step-up authorization, and rejects malformed cursors', async () => {
    const anonDeps = makeDeps(null);
    expect((await listChargebackRecords(new Request('https://portal.local/api/chargeback-records'), anonDeps)).status).toBe(401);

    const opDeps = makeDeps({ id: 'op_1', role: 'operator' });
    expect(
      (
        await submitChargebackRecord(
          new Request('https://portal.local/api/chargeback-records/cb_x/submit', { method: 'POST' }),
          'cb_x',
          opDeps,
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await listChargebackRecords(
          new Request('https://portal.local/api/chargeback-records?cursor=not-valid-base64!!!'),
          opDeps,
        )
      ).status,
    ).toBe(422);
  });
});
