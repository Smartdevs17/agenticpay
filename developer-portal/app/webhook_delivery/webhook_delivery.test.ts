import { describe, expect, it, vi } from 'vitest';
import { OPERATOR_COOKIE, STEP_UP_COOKIE } from '@/app/admin/guard';
import {
  createInMemoryOperatorSessionStore,
  createInMemoryStepUpSessionStore,
  createSecurityEvents,
  type Clock,
  type SecurityEvent,
} from '@/lib/webauthn';
import { GRANT_AUDIENCE, GRANT_ISSUER, GRANT_TTL_SECONDS, mintWebhookDeliveryGrant, readGrantSecret } from './grant';
import { handleWebhookDelivery, readWebhookDeliveryConfig, type WebhookDeliveryDeps } from './handler';

const SECRET = 'portal-grant-secret-'.padEnd(40, 'x');
const JOB_URL = 'https://edge.test/api/v1/webhook-delivery';

async function setup(options: { stepUp?: boolean } = {}) {
  let now = Date.parse('2026-12-18T10:00:00Z');
  const clock: Clock = { now: () => now };
  const operatorSessions = createInMemoryOperatorSessionStore({ clock });
  const stepUpSessions = createInMemoryStepUpSessionStore({ clock });
  const emitted: SecurityEvent[] = [];
  const base = createSecurityEvents({ write: () => {} });
  const events = {
    emit: (event: SecurityEvent) => {
      emitted.push(event);
      base.emit(event);
    },
    snapshot: base.snapshot,
  };
  const operator = await operatorSessions.issue('op-1');
  const stepUp = options.stepUp === false ? null : await stepUpSessions.issue({ operatorId: 'op-1', credentialId: 'cred-1' });
  const fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ replayed: true }), { status: 200 }));
  const deps: WebhookDeliveryDeps = {
    operatorSessions,
    stepUpSessions,
    events,
    clock,
    jobUrl: JOB_URL,
    grantSecret: SECRET,
    fetcher,
  };
  const cookies = [`${OPERATOR_COOKIE}=${operator.sessionId}`, ...(stepUp ? [`${STEP_UP_COOKIE}=${stepUp.sessionId}`] : [])];
  const request = (body: unknown, cookieHeader = cookies.join('; '), extraHeaders: Record<string, string> = {}) =>
    new Request('https://portal.test/webhook_delivery', {
      method: 'POST',
      headers: { cookie: cookieHeader, 'content-type': 'application/json', 'x-trace-id': 'trace-1', ...extraHeaders },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { deps, fetcher, emitted, request, stepUp, advance: (ms: number) => (now += ms) };
}

function grantClaims(fetcher: ReturnType<typeof vi.fn>) {
  const authorization = (fetcher.mock.calls[0][1].headers as Record<string, string>).authorization;
  expect(authorization).toMatch(/^StepUp v1\./);
  return JSON.parse(Buffer.from(authorization.split('.')[1], 'base64url').toString());
}

describe('POST /webhook_delivery', () => {
  it('forwards a replay with a grant bound to the operator, passkey and delivery', async () => {
    const { deps, fetcher, emitted, request, stepUp } = await setup();
    const response = await handleWebhookDelivery(request({ action: 'replay', deliveryId: 'dlq-42' }), deps);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(fetcher).toHaveBeenCalledWith(JOB_URL, expect.objectContaining({ method: 'POST' }));
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ action: 'replay', deliveryId: 'dlq-42' });
    const claims = grantClaims(fetcher);
    expect(claims).toMatchObject({
      iss: GRANT_ISSUER,
      aud: GRANT_AUDIENCE,
      sub: 'op-1',
      cred: 'cred-1',
      sid: stepUp!.sessionId,
      act: 'replay',
      dly: 'dlq-42',
    });
    expect(claims.exp - claims.iat).toBe(GRANT_TTL_SECONDS);
    expect(emitted.map((e) => e.name)).toEqual(['admin.access_granted', 'webhook_delivery.authorized']);
    expect(emitted[1]).toMatchObject({ credentialId: 'cred-1', traceId: 'trace-1', reason: 'replay:dlq-42' });
  });

  it('mints a fresh one-time grant per request', async () => {
    const { deps, fetcher, request } = await setup();
    await handleWebhookDelivery(request({ action: 'replay', deliveryId: 'dlq-42' }), deps);
    await handleWebhookDelivery(request({ action: 'replay', deliveryId: 'dlq-42' }), deps);
    const first = (fetcher.mock.calls[0][1].headers as Record<string, string>).authorization;
    const second = (fetcher.mock.calls[1][1].headers as Record<string, string>).authorization;
    expect(first).not.toBe(second);
  });

  it('requires a step-up, not just an operator session', async () => {
    const { deps, fetcher, emitted, request } = await setup({ stepUp: false });
    const response = await handleWebhookDelivery(request({ action: 'replay', deliveryId: 'dlq-42' }), deps);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'STEP_UP_REQUIRED' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(emitted).toEqual([expect.objectContaining({ name: 'admin.access_denied', reason: 'no-step-up-session' })]);
  });

  it('rejects callers without any session', async () => {
    const { deps, fetcher, request } = await setup();
    const response = await handleWebhookDelivery(request({ action: 'replay', deliveryId: 'dlq-42' }, ''), deps);
    expect(response.status).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects an expired step-up session', async () => {
    const { deps, fetcher, request, advance } = await setup();
    advance(60 * 60_000);
    const response = await handleWebhookDelivery(request({ action: 'replay', deliveryId: 'dlq-42' }), deps);
    expect([401, 403]).toContain(response.status);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['malformed JSON', '{nope'],
    ['an unknown action', { action: 'purge', deliveryId: 'dlq-42' }],
    ['a path-traversal id', { action: 'replay', deliveryId: '../dlq' }],
    ['an extra field', { action: 'replay', deliveryId: 'dlq-42', endpoint: 'https://evil.test' }],
    ['a missing id', { action: 'discard' }],
  ])('rejects %s after the gate', async (_label, body) => {
    const { deps, fetcher, emitted, request } = await setup();
    const response = await handleWebhookDelivery(request(body), deps);
    expect(response.status).toBe(400);
    expect(fetcher).not.toHaveBeenCalled();
    expect(emitted.at(-1)).toMatchObject({ name: 'webhook_delivery.rejected', reason: 'INVALID_INPUT' });
  });

  it('rejects oversized bodies', async () => {
    const { deps, fetcher, request } = await setup();
    const big = JSON.stringify({ action: 'replay', deliveryId: 'dlq-42', pad: 'x'.repeat(2048) });
    expect((await handleWebhookDelivery(request(big), deps)).status).toBe(413);
    const declared = request({ action: 'replay', deliveryId: 'dlq-42' }, undefined, { 'content-length': '99999' });
    expect((await handleWebhookDelivery(declared, deps)).status).toBe(413);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('fails closed when the job is not configured', async () => {
    const { deps, fetcher, emitted, request } = await setup();
    const response = await handleWebhookDelivery(request({ action: 'replay', deliveryId: 'dlq-42' }), {
      ...deps,
      jobUrl: undefined,
      grantSecret: undefined,
    });
    expect(response.status).toBe(503);
    expect(fetcher).not.toHaveBeenCalled();
    expect(emitted.at(-1)).toMatchObject({ name: 'webhook_delivery.failed', reason: 'NOT_CONFIGURED' });
  });

  it('reports job failures and an unreachable job', async () => {
    const { deps, fetcher, emitted, request } = await setup();
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'GRANT_REPLAYED' } }), { status: 409 }));
    expect((await handleWebhookDelivery(request({ action: 'replay', deliveryId: 'dlq-42' }), deps)).status).toBe(409);
    expect(emitted.at(-1)).toMatchObject({ name: 'webhook_delivery.failed', reason: 'JOB_409' });

    fetcher.mockRejectedValueOnce(new TypeError('network'));
    expect((await handleWebhookDelivery(request({ action: 'replay', deliveryId: 'dlq-42' }), deps)).status).toBe(502);
    expect(emitted.at(-1)).toMatchObject({ name: 'webhook_delivery.failed', reason: 'JOB_UNREACHABLE' });
  });
});

describe('webhook delivery configuration', () => {
  it('requires a long grant secret and an http(s) job URL', () => {
    expect(() => readGrantSecret({})).toThrow(/WEBHOOK_DELIVERY_GRANT_SECRET/);
    expect(() => readGrantSecret({ WEBHOOK_DELIVERY_GRANT_SECRET: 'short' })).toThrow();
    expect(readGrantSecret({ WEBHOOK_DELIVERY_GRANT_SECRET: SECRET })).toBe(SECRET);
    expect(() => readWebhookDeliveryConfig({ WEBHOOK_DELIVERY_GRANT_SECRET: SECRET })).toThrow(/JOB_URL/);
    expect(() =>
      readWebhookDeliveryConfig({ WEBHOOK_DELIVERY_GRANT_SECRET: SECRET, WEBHOOK_DELIVERY_JOB_URL: 'ftp://x' }),
    ).toThrow();
    expect(
      readWebhookDeliveryConfig({ WEBHOOK_DELIVERY_GRANT_SECRET: SECRET, WEBHOOK_DELIVERY_JOB_URL: JOB_URL }),
    ).toEqual({ jobUrl: JOB_URL, grantSecret: SECRET });
  });

  it('refuses to mint with a short secret', () => {
    expect(() =>
      mintWebhookDeliveryGrant({
        secret: 'short',
        stepUp: { sessionId: 's', operatorId: 'o', credentialId: 'c', issuedAt: 0, expiresAt: 1 },
        action: 'replay',
        deliveryId: 'd',
        now: 0,
      }),
    ).toThrow();
  });
});
