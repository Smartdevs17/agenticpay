import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { verifyAuditChain, type MandateAuditEntry } from '../audit_log.js';
import { createDirectDebitMandateRouter, type DirectDebitRouter } from '../router.js';
import { DIRECT_DEBIT_SIGNATURE_HEADER, signDirectDebitPayload } from '../signature.js';

const SECRET = 'test-webhook-secret-'.padEnd(40, 'x');
const clock = 1_800_000_000_000;
let server: Server;
let base: string;
let dd: DirectDebitRouter;

beforeAll(async () => {
  dd = createDirectDebitMandateRouter({
    webhookSecrets: [SECRET],
    fingerprintSecret: 'fp_'.padEnd(40, 'y'),
    // The real check is the edge service token; tests pick it with a header.
    auditAuth: (req, res, next) => (req.header('x-test-service') === 'edge' ? next() : res.status(401).json({ error: { code: 'SERVICE_TOKEN_REQUIRED' } })),
    now: () => clock,
  });
  const app = express();
  app.use('/api/v1/direct-debit', dd.router);
  // A global JSON parser after the router must not break signature checks.
  app.use(express.json());
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/direct-debit`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

function deliver(event: unknown, options: { secret?: string; at?: number; header?: string } = {}) {
  const body = JSON.stringify(event);
  const header = options.header ?? signDirectDebitPayload(options.secret ?? SECRET, body, Math.floor((options.at ?? clock) / 1000));
  return fetch(`${base}/webhooks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [DIRECT_DEBIT_SIGNATURE_HEADER]: header },
    body,
  });
}

const report = (reference: string, ip: string) =>
  fetch(`${base}/abuse-reports`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ mandateReference: reference, category: 'unauthorized_debit' }),
  });

describe('direct debit mandate webhooks', () => {
  it('creates and activates a mandate, then accepts a debit within its cap', async () => {
    let res = await deliver({ id: 'evt_1', type: 'mandate.created', data: { mandateId: 'md_1', reference: 'REF-1', merchantId: 'm_1', currency: 'GBP', maxAmountMinor: '5000' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true, mandateId: 'md_1', status: 'pending' });

    res = await deliver({ id: 'evt_2', type: 'mandate.activated', data: { mandateId: 'md_1' } });
    expect(await res.json()).toMatchObject({ status: 'active' });

    res = await deliver({ id: 'evt_3', type: 'debit.requested', data: { debitId: 'db_1', mandateId: 'md_1', amountMinor: '4999', currency: 'GBP' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'accepted' });
  });

  it('refuses unsigned, stale and wrongly signed deliveries before parsing them', async () => {
    const event = { id: 'evt_x', type: 'mandate.activated', data: { mandateId: 'md_1' } };
    expect((await deliver(event, { header: '' })).status).toBe(401);
    expect((await deliver(event, { at: clock - 301_000 })).status).toBe(401);
    expect((await deliver(event, { secret: 'attacker_'.padEnd(40, 'a') })).status).toBe(401);
    expect(dd.metrics.rejectedSignature).toMatchObject({ missing: 1, stale: 1, mismatch: 1 });
  });

  it('replays the original answer for a repeated event id, so a retry cannot flip a refusal', async () => {
    const overCap = { id: 'evt_4', type: 'debit.requested', data: { debitId: 'db_2', mandateId: 'md_1', amountMinor: '5001', currency: 'GBP' } };
    const first = await deliver(overCap);
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({ error: { code: 'AMOUNT_EXCEEDS_MANDATE' } });

    const retry = await deliver(overCap);
    expect(retry.status).toBe(409);
    expect(retry.headers.get('idempotent-replayed')).toBe('true');
    expect(dd.metrics.duplicates).toBe(1);
  });

  it('suspends a mandate on a provider dispute and refuses further debits', async () => {
    expect((await deliver({ id: 'evt_5', type: 'mandate.disputed', data: { mandateId: 'md_1' } })).status).toBe(200);
    const res = await deliver({ id: 'evt_6', type: 'debit.requested', data: { debitId: 'db_3', mandateId: 'md_1', amountMinor: '10', currency: 'GBP' } });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'MANDATE_NOT_ACTIVE' } });
  });

  it('answers illegal transitions, unknown mandates and bad payloads with distinct codes', async () => {
    expect((await deliver({ id: 'evt_7', type: 'mandate.activated', data: { mandateId: 'md_1' } })).status).toBe(409);
    expect((await deliver({ id: 'evt_8', type: 'mandate.cancelled', data: { mandateId: 'md_404' } })).status).toBe(404);
    expect((await deliver({ id: 'evt_9', type: 'mandate.created', data: { mandateId: 'md_2', reference: 'R', merchantId: 'm', currency: 'GBP', maxAmountMinor: 5000 } })).status).toBe(422);
    expect((await deliver({ id: 'evt_10', type: 'mandate.exploded', data: {} })).status).toBe(400);
    expect((await deliver({ type: 'mandate.activated', data: {} })).status).toBe(400);
  });
});

describe('abuse reports and the audit feed', () => {
  it('accepts public reports with the same answer for known and unknown references', async () => {
    const known = await report('REF-1', '203.0.113.1');
    const unknown = await report('REF-NOPE', '203.0.113.1');
    expect(known.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(Object.keys((await known.json()).data)).toEqual(Object.keys((await unknown.json()).data));

    const bad = await fetch(`${base}/abuse-reports`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"category":"spam"}' });
    expect(bad.status).toBe(400);
  });

  it('serves a verifiable audit feed to the edge only', async () => {
    expect((await fetch(`${base}/audit`)).status).toBe(401);

    const res = await fetch(`${base}/audit`, { headers: { 'x-test-service': 'edge' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const { data } = (await res.json()) as { data: { entries: MandateAuditEntry[]; head: string; size: number } };
    expect(data.size).toBe(data.entries.length);
    expect(verifyAuditChain(data.entries)).toEqual({ ok: true, head: data.head });
    expect(data.entries.map((entry) => entry.action)).toContain('mandate.suspended');

    const page = await fetch(`${base}/audit?after=2&limit=2`, { headers: { 'x-test-service': 'edge' } });
    const paged = (await page.json()) as { data: { entries: MandateAuditEntry[]; anchor: { seq: number; hash: string } } };
    expect(paged.data.entries.map((entry) => entry.seq)).toEqual([3, 4]);
    expect(verifyAuditChain(paged.data.entries, paged.data.anchor)).toMatchObject({ ok: true });
    expect((await fetch(`${base}/audit?after=-5`, { headers: { 'x-test-service': 'edge' } })).status).toBe(400);
  });
});
