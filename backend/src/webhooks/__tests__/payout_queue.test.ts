import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import express, { type RequestHandler } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkPayout,
  comparePayouts,
  createPayoutQueueWebhookRouter,
  MAX_BATCH,
  MAX_ID_BYTES,
  type PayoutQueueWebhookOptions,
  type QueuedPayout,
} from '../payout_queue.js';

const VECTORS = fileURLToPath(
  new URL('../../../../contracts/batch_payout/payout_queue/vectors.txt', import.meta.url),
);
const NOW = 1_800_000_000;

const payout = {
  id: 'p-1',
  batchId: 'b-1',
  recipientId: 'r-1',
  createdAt: NOW - 60,
  scheduledFor: NOW + 3_600,
  amount: '1000',
};

describe('checkPayout matches the no_std crate (#1790)', () => {
  const lines = readFileSync(VECTORS, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));

  it('has the shared cases', () => {
    expect(lines.length).toBeGreaterThanOrEqual(10);
  });

  const text = (s: string) => (s === '<empty>' ? '' : s === '<blank>' ? '   ' : s);
  for (const line of lines) {
    const f = line.split('|').map((s) => s.trim());
    it(`vector ${f[0]}`, () => {
      expect(f).toHaveLength(9);
      const result = checkPayout(
        {
          id: text(f[2]),
          batchId: text(f[3]),
          recipientId: text(f[4]),
          createdAt: Number(f[5]),
          scheduledFor: Number(f[6]),
          amount: f[7],
        },
        Number(f[1]),
      );
      const codes = result.ok ? [] : result.codes;
      expect(codes).toEqual(f[8] === 'ok' ? [] : f[8].split(',').map((s) => s.trim()));
    });
  }
});

describe('checkPayout input handling', () => {
  it('returns a typed payout with a bigint amount', () => {
    expect(checkPayout({ ...payout, amount: 1000 }, NOW)).toEqual({
      ok: true,
      payout: { ...payout, amount: 1000n },
    });
  });

  it('caps ids at 128 bytes, counting UTF-8 bytes', () => {
    expect(checkPayout({ ...payout, id: 'x'.repeat(MAX_ID_BYTES) }, NOW).ok).toBe(true);
    expect(checkPayout({ ...payout, id: 'x'.repeat(MAX_ID_BYTES + 1) }, NOW)).toEqual({ ok: false, codes: ['invalid_id'] });
    expect(checkPayout({ ...payout, id: 'é'.repeat(65) }, NOW)).toEqual({ ok: false, codes: ['invalid_id'] });
  });

  it('rejects malformed amounts and times instead of coercing them', () => {
    for (const amount of ['1.5', '1e3', ' 1', '01', 1.5, Number.MAX_SAFE_INTEGER + 2, null, undefined]) {
      expect(checkPayout({ ...payout, amount }, NOW)).toMatchObject({ ok: false, codes: ['invalid_amount'] });
    }
    for (const createdAt of [-1, 1.5, '1799999940', null]) {
      expect(checkPayout({ ...payout, createdAt }, NOW)).toMatchObject({ ok: false, codes: ['invalid_time'] });
    }
  });

  it('treats a non-object as missing every field', () => {
    expect(checkPayout(null, NOW)).toEqual({
      ok: false,
      codes: ['invalid_id', 'invalid_batch_id', 'invalid_recipient', 'invalid_amount', 'invalid_time'],
    });
  });

  it('orders the queue by schedule, creation, then id bytes', () => {
    const p = (id: string, scheduledFor: number, createdAt: number): QueuedPayout => ({
      ...payout,
      id,
      scheduledFor,
      createdAt,
      amount: 1n,
    });
    const q = [p('b', 10, 5), p('a', 10, 5), p('z', 10, 4), p('y', 9, 9)].sort(comparePayouts);
    expect(q.map((x) => x.id)).toEqual(['y', 'z', 'a', 'b']);
  });
});

describe('payout queue webhook', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  async function start(options: Partial<PayoutQueueWebhookOptions> = {}) {
    const allow: RequestHandler = (_req, _res, next) => next();
    const hook = createPayoutQueueWebhookRouter({ now: () => NOW * 1000, auth: allow, ...options });
    const app = express();
    app.use('/api/v1/payout-queue', hook.router);
    server = app.listen(0);
    await new Promise((resolve) => server!.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/payout-queue`;
    const post = (body: unknown) =>
      fetch(`${base}/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    return { post, metrics: hook.metrics };
  }

  it('accepts a single payout and hands it off', async () => {
    const onAccepted = vi.fn();
    const { post, metrics } = await start({ onAccepted });
    const res = await post({ event: 'payout.queued', payout });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: 'accepted', accepted: [{ id: 'p-1', due: false }], rejected: [] });
    expect(onAccepted).toHaveBeenCalledWith([{ ...payout, amount: 1000n }]);
    expect(metrics()).toEqual({ accepted: 1, rejected: {}, malformed: 0 });
  });

  it('admits the good part of a batch in queue order and explains the rest', async () => {
    const onAccepted = vi.fn();
    const { post, metrics } = await start({ onAccepted });
    const res = await post({
      event: 'payout.batch',
      payouts: [
        { ...payout, id: 'later', scheduledFor: NOW + 7_200 },
        { ...payout, id: 'stale', createdAt: NOW - 90_000 },
        { ...payout, id: 'due', scheduledFor: NOW },
        { ...payout, id: 'due' },
        'junk',
      ],
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      status: 'partial',
      accepted: [
        { id: 'due', due: true },
        { id: 'later', due: false },
      ],
      rejected: [
        { index: 1, id: 'stale', codes: ['too_old'] },
        { index: 3, id: 'due', codes: ['duplicate_id'] },
        { index: 4, codes: ['invalid_id', 'invalid_batch_id', 'invalid_recipient', 'invalid_amount', 'invalid_time'] },
      ],
    });
    expect(onAccepted.mock.calls[0][0].map((p: QueuedPayout) => p.id)).toEqual(['due', 'later']);
    expect(metrics().rejected).toMatchObject({ too_old: 1, duplicate_id: 1, invalid_time: 1 });
  });

  it('answers 422 when nothing is admitted, without a hand-off', async () => {
    const onAccepted = vi.fn();
    const { post } = await start({ onAccepted });
    const res = await post({ event: 'payout.queued', payout: { ...payout, amount: '0' } });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ status: 'rejected', rejected: [{ codes: ['invalid_amount'] }] });
    expect(onAccepted).not.toHaveBeenCalled();
  });

  it('answers 400 for a malformed envelope', async () => {
    const { post, metrics } = await start();
    expect((await post({ event: 'payout.deleted', payout })).status).toBe(400);
    expect((await post({ event: 'payout.batch', payouts: [] })).status).toBe(400);
    expect((await post({ event: 'payout.batch', payouts: Array(MAX_BATCH + 1).fill(payout) })).status).toBe(400);
    expect((await post([payout])).status).toBe(400);
    expect(metrics().malformed).toBe(4);
  });

  it('answers 503 when the hand-off fails, so the sender retries', async () => {
    const { post } = await start({ onAccepted: () => Promise.reject(new Error('queue down')) });
    expect((await post({ event: 'payout.queued', payout })).status).toBe(503);
  });
});
