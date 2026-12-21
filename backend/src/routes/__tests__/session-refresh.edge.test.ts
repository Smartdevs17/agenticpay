/**
 * Session refresh end to end (#1754): the real edge job against the real
 * refresh and webhook routes. Only Postgres, Redis and KV are in memory.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';

type Row = Record<string, unknown> & { id: string };

const db = vi.hoisted(() => {
  const rows: Row[] = [];
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => {
      const after = (value as { gt?: Date } | null)?.gt;
      return after ? (row[key] as Date) > after : row[key] === value;
    });
  const refreshToken = {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const row: Row = { id: `rt-${rows.length + 1}`, revoked: false, revokedAt: null, revokeReason: null, ...data };
      rows.push(row);
      return row;
    },
    findUnique: async ({ where }: { where: Record<string, unknown> }) => {
      const row = rows.find((candidate) => matches(candidate, where));
      return row ? { ...row } : null;
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = rows.filter((row) => matches(row, where));
      hit.forEach((row) => Object.assign(row, data));
      return { count: hit.length };
    },
    count: async ({ where }: { where: Record<string, unknown> }) => rows.filter((row) => matches(row, where)).length,
  };
  const prisma = { refreshToken, $transaction: (run: (tx: unknown) => unknown) => run(prisma) };
  return { rows, prisma };
});

vi.mock('../../lib/prisma.js', () => ({ prisma: db.prisma }));
vi.mock('../../config/rate-limit-redis.js', () => ({ getSharedRateLimitRedis: async () => null }));
const metrics = vi.hoisted(() => ({ increment: vi.fn() }));
vi.mock('../../observability/datadog.js', () => ({ default: metrics }));
// Tests would otherwise load the stale compiled errorHandler.js instead of the source.
vi.mock('../../middleware/errorHandler.js', () => import('../../middleware/errorHandler.ts'));

import {
  retrySessionEvents,
  runSessionRefreshJob,
  type SessionRefreshEnv,
} from '../../../../workers/src/jobs/session_refresh/index';
import { getJwtService } from '../../auth/jwt.js';
import { REUSE_GRACE_MS, issueTokenFamily } from '../../auth/token-rotation.js';
import { errorHandler } from '../../middleware/errorHandler.js';
import { ServiceTokenVerifier, serviceAuthentication, setServiceTokenVerifier } from '../../middleware/serviceAuth.js';
import { listWebhookDeliveries, stopWebhookWorker, upsertWebhookConfig } from '../../services/webhooks.js';
import { sessionRefreshRouter } from '../token-refresh.js';
import { webhooksRouter } from '../webhooks.js';

let server: Server;
let env: SessionRefreshEnv;
let tenantId: string;
let senderIsDown = false;
let run = 0;
const kv = new Map<string, string>();

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(serviceAuthentication());
  app.use('/api/v1/auth', sessionRefreshRouter);
  app.use('/api/v1/webhooks', (_req, res, next) => (senderIsDown ? res.status(503).end() : next()), webhooksRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  env = {
    API_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    EDGE_CACHE: {
      get: async (key) => kv.get(key) ?? null,
      put: async (key, value) => void kv.set(key, value),
      delete: async (key) => void kv.delete(key),
      list: async ({ prefix }) => ({
        keys: [...kv.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      }),
    },
  };
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  metrics.increment.mockClear();
  db.rows.length = 0;
  kv.clear();
  senderIsDown = false;
  tenantId = `tenant-${(run += 1)}`;
  upsertWebhookConfig({ merchantId: tenantId, url: 'https://merchant.test/hooks', secret: 's'.repeat(32) });
  stopWebhookWorker(); // Deliveries stay queued: sending to the merchant is the sender's own business.
});

afterEach(() => {
  vi.restoreAllMocks();
  setServiceTokenVerifier();
});

interface ReplyBody {
  refreshToken: string;
  error: { details: unknown };
}

const refresh = async (refreshToken: string, edgeEnv = env) => {
  const response = await runSessionRefreshJob(
    new Request('https://edge.test/api/v1/auth/refresh', { method: 'POST', body: JSON.stringify({ refreshToken }) }),
    edgeEnv,
    { log: () => {} },
  );
  return { status: response.status, body: (await response.json()) as ReplyBody };
};
const queued = () => listWebhookDeliveries().filter((delivery) => delivery.merchantId === tenantId);

describe('session refresh, edge to backend', () => {
  it('exposes only the refresh route, not the login that trusts x-user-id', () => {
    expect(sessionRefreshRouter.stack.map((layer) => layer.route?.path)).toEqual(['/refresh']);
  });

  it('refreshes without a webhook when called directly and service tokens are optional', async () => {
    setServiceTokenVerifier(new ServiceTokenVerifier({ mode: 'optional' }));
    const { refreshToken } = await issueTokenFamily('user-1', tenantId);

    const direct = await fetch(`${env.API_BASE_URL}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });

    expect(direct.status).toBe(200);
    expect(queued()).toEqual([]);
  });

  it('serves only the edge when service tokens are enforced', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const certificate = 'a'.repeat(64);
    const key = {
      kid: 'edge-test',
      service: 'agenticpay-edge',
      publicKey: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      scopes: ['edge:proxy', 'edge:forward-client-ip'],
    };
    setServiceTokenVerifier(new ServiceTokenVerifier({ mode: 'enforce', keys: [key], clientCertHeader: 'x-client-cert' }));
    const { refreshToken } = await issueTokenFamily('user-1', tenantId);

    const direct = await fetch(`${env.API_BASE_URL}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    expect(direct.status).toBe(401);
    expect(db.rows).toEqual([expect.objectContaining({ revoked: false })]);

    const viaEdge = await refresh(refreshToken, {
      ...env,
      SERVICE_TOKEN_PRIVATE_KEY: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
      SERVICE_TOKEN_KEY_ID: key.kid,
      SERVICE_MTLS_CERT_SHA256: certificate,
      BACKEND_MTLS: {
        fetch: (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set('x-client-cert', certificate);
          return fetch(input, { ...init, headers });
        },
      },
    });
    expect(viaEdge.status).toBe(200);
    expect(queued()).toHaveLength(1);
  });

  it('rotates the token and queues one signed webhook', async () => {
    const { refreshToken } = await issueTokenFamily('user-1', tenantId);

    const { status, body } = await refresh(refreshToken);

    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(['accessToken', 'accessTokenExpiresAt', 'refreshToken', 'refreshTokenExpiresAt']);
    expect(body.refreshToken).not.toBe(refreshToken);
    expect(queued()).toHaveLength(1);
    expect(JSON.stringify(queued()[0])).toContain('session.refreshed');
    expect(JSON.stringify(queued()[0])).not.toContain(body.refreshToken);
    expect((await refresh(body.refreshToken)).status).toBe(200);
  });

  it('gives simultaneous refreshes one new session and one webhook', async () => {
    const { refreshToken } = await issueTokenFamily('user-1', tenantId);

    const results = await Promise.all([1, 2, 3].map(() => refresh(refreshToken)));

    expect(results.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    const outcomes = metrics.increment.mock.calls.map(([name, , tags]) => `${name} ${tags.outcome}`);
    expect(outcomes.sort()).toEqual([
      'session_refresh.rotations already_rotated',
      'session_refresh.rotations already_rotated',
      'session_refresh.rotations refreshed',
    ]);
    expect(results.find(({ status }) => status === 409)?.body.error.details).toEqual({ reason: 'already_rotated' });
    expect(db.rows.filter((row) => !row.revoked)).toHaveLength(1);
    expect(queued()).toHaveLength(1);
  });

  it('ends the session on late reuse and reports it once', async () => {
    const { refreshToken } = await issueTokenFamily('user-1', tenantId);
    const next = await refresh(refreshToken);
    db.rows[0].revokedAt = new Date(Date.now() - REUSE_GRACE_MS - 1);

    const reuse = await refresh(refreshToken);
    await refresh(refreshToken);

    expect(reuse).toMatchObject({ status: 401, body: { error: { details: { reason: 'family_compromised' } } } });
    expect(JSON.stringify(reuse.body)).not.toContain(tenantId);
    expect((await refresh(next.body.refreshToken)).status).toBe(401);
    expect(queued().filter((delivery) => JSON.stringify(delivery).includes('session.compromised'))).toHaveLength(1);
  });

  it('keeps the refresh token usable when the access token cannot be signed', async () => {
    const { refreshToken } = await issueTokenFamily('user-1', tenantId);
    vi.spyOn(getJwtService(), 'issue').mockImplementationOnce(() => {
      throw new Error('JWT_SECRET_PREVIOUS must be at least 32 characters');
    });

    expect((await refresh(refreshToken)).status).toBe(502);
    expect(queued()).toEqual([]);
    expect((await refresh(refreshToken)).status).toBe(200);
  });

  it('does not report reuse in a session that had already expired', async () => {
    const { refreshToken } = await issueTokenFamily('user-1', tenantId);
    await refresh(refreshToken);
    db.rows[0].revokedAt = new Date(Date.now() - REUSE_GRACE_MS - 1);
    db.rows[1].slidingExpiresAt = new Date(Date.now() - 1);

    expect((await refresh(refreshToken)).status).toBe(401);
    expect(queued().filter((delivery) => JSON.stringify(delivery).includes('session.compromised'))).toEqual([]);
  });

  it('answers 502, not a client error, when the database is unreachable', async () => {
    const { refreshToken } = await issueTokenFamily('user-1', tenantId);
    vi.spyOn(db.prisma.refreshToken, 'findUnique').mockRejectedValueOnce(
      Object.assign(new Error("Can't reach database server"), { code: 'P1001' }),
    );

    expect((await refresh(refreshToken)).status).toBe(502);
    expect((await refresh(refreshToken)).status).toBe(200);
  });

  it('refreshes while the webhook sender is down, then delivers the event once', async () => {
    const { refreshToken } = await issueTokenFamily('user-1', tenantId);
    senderIsDown = true;

    expect((await refresh(refreshToken)).status).toBe(200);
    expect(queued()).toHaveLength(0);
    expect(await retrySessionEvents(env, { log: () => {} })).toMatchObject({ waiting: 1 });

    senderIsDown = false;
    const [[key, stored]] = [...kv];
    expect(await retrySessionEvents(env, { log: () => {} })).toMatchObject({ sent: 1 });
    kv.set(key, stored); // The worker died after sending, before removing the event.
    expect(await retrySessionEvents(env, { log: () => {} })).toMatchObject({ sent: 1 });

    expect(queued()).toHaveLength(1);
    expect(kv.size).toBe(0);
  });
});
