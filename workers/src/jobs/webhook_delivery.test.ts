import { describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { kvReplayStore, runWebhookDeliveryJob, type ReplayStore } from './webhook_delivery';
// Grants are minted by the developer portal; verifying its real output here
// pins the cross-runtime token format (Node crypto -> Web Crypto).
import { mintWebhookDeliveryGrant } from '../../../developer-portal/app/webhook_delivery/grant';

const SECRET = 's'.repeat(48);
const NOW = Date.parse('2026-12-18T10:00:00Z');
const stepUp = {
  sessionId: 'stepup-1',
  operatorId: 'op-1',
  credentialId: 'cred-1',
  issuedAt: NOW - 60_000,
  expiresAt: NOW + 240_000,
};

function memoryReplayStore(): ReplayStore {
  const seen = new Set<string>();
  return {
    async seen(jti) {
      if (seen.has(jti)) return true;
      seen.add(jti);
      return false;
    },
  };
}

function grant(overrides: { action?: 'replay' | 'discard'; deliveryId?: string; now?: number; issuedAt?: number } = {}) {
  return mintWebhookDeliveryGrant({
    secret: SECRET,
    stepUp: { ...stepUp, issuedAt: overrides.issuedAt ?? stepUp.issuedAt },
    action: overrides.action ?? 'replay',
    deliveryId: overrides.deliveryId ?? 'dlq-42',
    now: overrides.now ?? NOW,
  }).token;
}

/** Re-sign arbitrary claims, to exercise claim checks the portal would never produce. */
function forge(claims: Record<string, unknown>, secret = SECRET) {
  const payload = `v1.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}

function claimsOf(token: string) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
}

function jobRequest(token: string | null, body: unknown = { action: 'replay', deliveryId: 'dlq-42' }, method = 'POST') {
  return new Request('https://edge.test/api/v1/webhook-delivery', {
    method,
    headers: {
      'content-type': 'application/json',
      'x-request-id': 'req-1',
      ...(token ? { authorization: `StepUp ${token}` } : {}),
    },
    body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
}

function setup() {
  const fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ replayed: true }), { status: 200 }));
  const lines: string[] = [];
  const replayStore = memoryReplayStore();
  const env = {
    API_BASE_URL: 'https://api.test/',
    WEBHOOK_DELIVERY_GRANT_SECRET: SECRET,
    WEBHOOK_DELIVERY_BACKEND_TOKEN: 'svc-token',
  };
  const run = (request: Request, now = NOW) =>
    runWebhookDeliveryJob(request, env, { fetcher, replayStore, now: () => now, log: (l) => lines.push(l) });
  return { fetcher, lines, run, env };
}

async function codeOf(response: Response) {
  return ((await response.json()) as { error: { code: string } }).error.code;
}

describe('webhook delivery job', () => {
  it('replays a delivery for a valid step-up grant and audits who approved it', async () => {
    const { fetcher, lines, run } = setup();
    const response = await run(jobRequest(grant()));

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(fetcher).toHaveBeenCalledWith('https://api.test/api/v1/webhooks/dlq/dlq-42/replay', expect.objectContaining({ method: 'POST' }));
    const headers = fetcher.mock.calls[0][1].headers as Headers;
    expect(headers.get('x-operator-id')).toBe('op-1');
    expect(headers.get('x-step-up-credential')).toBe('cred-1');
    expect(headers.get('authorization')).toBe('Bearer svc-token');
    expect(JSON.parse(lines[0])).toMatchObject({
      event: 'webhook_delivery.job',
      outcome: 'success',
      action: 'replay',
      deliveryId: 'dlq-42',
      operatorId: 'op-1',
      requestId: 'req-1',
    });
  });

  it('discards with DELETE when the grant says discard', async () => {
    const { fetcher, run } = setup();
    const token = grant({ action: 'discard' });
    const response = await run(jobRequest(token, { action: 'discard', deliveryId: 'dlq-42' }));
    expect(response.status).toBe(200);
    expect(fetcher).toHaveBeenCalledWith('https://api.test/api/v1/webhooks/dlq/dlq-42', expect.objectContaining({ method: 'DELETE' }));
  });

  it('accepts a grant only once', async () => {
    const { fetcher, run } = setup();
    const token = grant();
    expect((await run(jobRequest(token))).status).toBe(200);
    const replay = await run(jobRequest(token));
    expect(replay.status).toBe(409);
    expect(await codeOf(replay)).toBe('GRANT_REPLAYED');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('refuses a grant for a different action or delivery', async () => {
    const { fetcher, run } = setup();
    const otherDelivery = await run(jobRequest(grant(), { action: 'replay', deliveryId: 'dlq-43' }));
    expect(await codeOf(otherDelivery)).toBe('GRANT_BINDING_MISMATCH');
    const otherAction = await run(jobRequest(grant(), { action: 'discard', deliveryId: 'dlq-42' }));
    expect(otherAction.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not burn a grant on a rejected request', async () => {
    const { run } = setup();
    const token = grant();
    expect((await run(jobRequest(token, { action: 'replay', deliveryId: 'dlq-43' }))).status).toBe(403);
    expect((await run(jobRequest(token))).status).toBe(200);
  });

  it.each([
    ['missing', null, 'GRANT_MISSING'],
    ['garbage', 'not-a-token', 'GRANT_MALFORMED'],
    ['wrong version', 'v2.e30.AAAA', 'GRANT_MALFORMED'],
    ['oversized', `v1.${'a'.repeat(3000)}.b`, 'GRANT_MALFORMED'],
  ])('rejects a %s grant', async (_label, token, code) => {
    const { fetcher, run } = setup();
    const response = await run(jobRequest(token));
    expect(response.status).toBe(401);
    expect(await codeOf(response)).toBe(code);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects a grant signed with another secret or tampered with', async () => {
    const { run } = setup();
    const foreign = forge(claimsOf(grant()), 'x'.repeat(48));
    expect(await codeOf(await run(jobRequest(foreign)))).toBe('GRANT_SIGNATURE_INVALID');

    const [v, , sig] = grant().split('.');
    const tamperedClaims = Buffer.from(JSON.stringify({ ...claimsOf(grant()), dly: 'dlq-99' })).toString('base64url');
    expect(await codeOf(await run(jobRequest(`${v}.${tamperedClaims}.${sig}`)))).toBe('GRANT_SIGNATURE_INVALID');
  });

  it('enforces lifetime, audience and step-up freshness', async () => {
    const { run } = setup();
    expect(await codeOf(await run(jobRequest(grant()), NOW + 61_000))).toBe('GRANT_EXPIRED');
    expect(await codeOf(await run(jobRequest(grant({ now: NOW + 120_000 }))))).toBe('GRANT_NOT_YET_VALID');

    const base = claimsOf(grant());
    expect(await codeOf(await run(jobRequest(forge({ ...base, aud: 'payments' }))))).toBe('GRANT_AUDIENCE_INVALID');
    expect(await codeOf(await run(jobRequest(forge({ ...base, exp: base.iat + 3600 }))))).toBe('GRANT_TOO_LONG_LIVED');
    const stale = await run(jobRequest(grant({ issuedAt: NOW - 10 * 60_000 })));
    expect(stale.status).toBe(403);
    expect(await codeOf(stale)).toBe('STEP_UP_STALE');
  });

  it('rejects malformed, extra-field and oversized job bodies', async () => {
    const { run } = setup();
    expect(await codeOf(await run(jobRequest(grant(), '{oops')))).toBe('INVALID_REQUEST');
    expect(await codeOf(await run(jobRequest(grant(), { action: 'replay', deliveryId: 'dlq-42', force: true })))).toBe(
      'INVALID_REQUEST',
    );
    expect(await codeOf(await run(jobRequest(grant(), { action: 'replay', deliveryId: '../../admin' })))).toBe(
      'INVALID_REQUEST',
    );
    const huge = await run(jobRequest(grant(), { action: 'replay', deliveryId: 'dlq-42', pad: 'x'.repeat(4096) }));
    expect(huge.status).toBe(413);
  });

  it('fails closed without configuration and rejects other methods', async () => {
    const { fetcher } = setup();
    const unconfigured = await runWebhookDeliveryJob(jobRequest(grant()), { WEBHOOK_DELIVERY_GRANT_SECRET: 'short' }, { fetcher });
    expect(unconfigured.status).toBe(503);
    const noReplayStore = await runWebhookDeliveryJob(jobRequest(grant()), { WEBHOOK_DELIVERY_GRANT_SECRET: SECRET }, { fetcher });
    expect(noReplayStore.status).toBe(503);
    const { run } = setup();
    expect((await run(jobRequest(grant(), undefined, 'GET'))).status).toBe(405);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('returns 502 when the backend is unreachable', async () => {
    const { run, fetcher } = setup();
    fetcher.mockRejectedValueOnce(new TypeError('network'));
    expect((await run(jobRequest(grant()))).status).toBe(502);
  });
});

describe('kvReplayStore', () => {
  it('records a jti with at least the KV minimum TTL', async () => {
    const data = new Map<string, string>();
    const kv = {
      get: vi.fn(async (key: string) => data.get(key) ?? null),
      put: vi.fn(async (key: string, value: string) => void data.set(key, value)),
    };
    const store = kvReplayStore(kv);
    expect(await store.seen('jti-1', 10)).toBe(false);
    expect(kv.put).toHaveBeenCalledWith('webhook-delivery-grant:jti-1', '1', { expirationTtl: 60 });
    expect(await store.seen('jti-1', 10)).toBe(true);
  });
});
