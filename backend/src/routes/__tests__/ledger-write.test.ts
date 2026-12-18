import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';

// The real authMiddleware needs credentials; tests pick the principal with a header.
vi.mock('../../middleware/auth.js', () => ({
  authMiddleware: (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const id = req.header('x-test-user');
    if (!id) {
      res.status(401).json({ error: { code: 'UNAUTHENTICATED' } });
      return;
    }
    req.user = { id, tenantId: 'tenant-1', role: 'merchant', method: 'jwt' } as express.Request['user'];
    next();
  },
}));

import { createLedgerWriteRouter } from '../ledger-write.js';

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use('/api/v1/ledger', createLedgerWriteRouter());
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/ledger`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

const post = (path: string, user: string | null, body?: unknown, raw?: string) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(user ? { 'x-test-user': user } : {}),
    },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });

const entry = (nonce: string) => ({
  nonce,
  accountId: 'acct-1',
  direction: 'debit',
  amountMinor: '5000',
  currency: 'USD',
  reference: 'payout 77',
});

describe('ledger write routes', () => {
  it('issues a nonce, writes once and rejects the replay', async () => {
    const issued = await post('/nonces', 'user-1');
    expect(issued.status).toBe(201);
    expect(issued.headers.get('cache-control')).toBe('no-store');
    const { data } = (await issued.json()) as { data: { nonce: string } };

    const first = await post('/entries', 'user-1', entry(data.nonce));
    expect(first.status).toBe(201);
    const written = (await first.json()) as { data: { entryId: string } };

    const replay = await post('/entries', 'user-1', entry(data.nonce));
    expect(replay.status).toBe(409);
    expect(await replay.json()).toEqual({
      error: expect.objectContaining({ code: 'NONCE_REPLAYED', entryId: written.data.entryId }),
    });
  });

  it('rejects a nonce presented by another principal', async () => {
    const { data } = (await (await post('/nonces', 'user-1')).json()) as { data: { nonce: string } };
    const stolen = await post('/entries', 'user-2', entry(data.nonce));
    expect(stolen.status).toBe(403);
  });

  it('requires authentication', async () => {
    expect((await post('/nonces', null)).status).toBe(401);
  });

  it('rejects malformed and oversized bodies before the service', async () => {
    expect((await post('/entries', 'user-1', { nonce: 'x' })).status).toBe(400);
    const huge = JSON.stringify({ ...entry('n'.repeat(43)), reference: 'r'.repeat(8_000) });
    expect((await post('/entries', 'user-1', undefined, huge)).status).toBe(413);
  });
});
