import { describe, expect, it, vi } from 'vitest';
import {
  MAX_EVENTS_PER_RUN,
  PENDING_EVENT_PREFIX,
  PENDING_EVENT_TTL_SECONDS,
  WEBHOOK_EVENTS_PATH,
  retrySessionEvents,
  runSessionRefreshJob,
  type PendingEventStore,
  type SessionRefreshEnv,
} from './index';
import { SESSION_REFRESH_PATH } from '../../../../packages/payment-types/session_refresh';

const NOW = Date.parse('2026-12-21T00:00:00.000Z');
const OLD_TOKEN = 'a'.repeat(64);
const NEW_TOKEN = 'b'.repeat(64);
const family = { familyId: 'fam-1', userId: 'user-1', tenantId: 'tenant-1' };
const tokens = {
  accessToken: 'a.b.c',
  accessTokenExpiresAt: '2026-12-21T00:15:00.000Z',
  refreshToken: NEW_TOKEN,
  refreshTokenExpiresAt: '2026-12-28T00:00:00.000Z',
};

type Reply = Response | Error | Promise<Response>;

function setup(replies: { refresh?: () => Reply; webhook?: () => Reply } = {}) {
  const stored = new Map<string, string>();
  const store = {
    get: vi.fn(async (key: string) => stored.get(key) ?? null),
    put: vi.fn(async (key: string, value: string, _options?: { expirationTtl?: number }) => void stored.set(key, value)),
    delete: vi.fn(async (key: string) => void stored.delete(key)),
    list: vi.fn(async ({ prefix, limit }: { prefix: string; limit: number }) => {
      const names = [...stored.keys()].filter((name) => name.startsWith(prefix)).sort();
      return { keys: names.slice(0, limit).map((name) => ({ name })), list_complete: names.length <= limit };
    }),
  } satisfies PendingEventStore;
  const respond = {
    refresh: replies.refresh ?? (() => Response.json({ ...tokens, family })),
    webhook: replies.webhook ?? (() => Response.json({ id: 'whdel_1' }, { status: 202 })),
  };
  const backend = vi.fn(async (input: string | Request, _init?: RequestInit) => {
    const reply = await (String(input).endsWith(WEBHOOK_EVENTS_PATH) ? respond.webhook() : respond.refresh());
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const env: SessionRefreshEnv = {
    API_BASE_URL: 'http://backend.test/',
    EDGE_CACHE: store,
    BACKEND_MTLS: { fetch: backend },
  };
  const lines: Record<string, unknown>[] = [];
  const raw: string[] = [];
  const log = (line: string) => {
    raw.push(line);
    lines.push(JSON.parse(line));
  };
  const events = () =>
    backend.mock.calls
      .filter(([url]) => String(url).endsWith(WEBHOOK_EVENTS_PATH))
      .map(([, init]) => JSON.parse(String(init?.body)));
  return { env, store, stored, backend, respond, lines, raw, events, deps: { log, now: () => NOW } };
}

const refresh = (body: unknown = { refreshToken: OLD_TOKEN }, init: RequestInit = {}) =>
  new Request(`https://edge.test${SESSION_REFRESH_PATH}`, {
    method: 'POST',
    headers: { 'cf-ray': 'ray-1', 'cf-connecting-ip': '203.0.113.9' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  });

const refusal = (status: number, details: Record<string, unknown>, headers: Record<string, string> = {}) =>
  Response.json(
    { error: { code: 'ERR_AUTH_UNAUTHENTICATED', message: 'Refresh token refused', status, details } },
    { status, headers },
  );

const refusalWithoutReason = (status: number) =>
  Response.json({ error: { code: 'ERR_X', message: 'relation does not exist', status } }, { status });

describe('session refresh job', () => {
  it('returns the new tokens and tells the webhook sender once', async () => {
    const t = setup();

    const response = await runSessionRefreshJob(refresh(), t.env, t.deps);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(tokens);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-trace-id')).toBe('ray-1');

    const [url, init] = t.backend.mock.calls[0];
    expect(url).toBe('http://backend.test/api/v1/auth/refresh');
    expect(JSON.parse(String(init?.body))).toEqual({ refreshToken: OLD_TOKEN });
    const sent = new Headers(init?.headers);
    expect(sent.get('x-trace-id')).toBe('ray-1');
    expect(sent.get('x-real-ip')).toBe('203.0.113.9');

    expect(t.events()).toEqual([
      {
        merchantId: 'tenant-1',
        type: 'session.refreshed',
        idempotencyKey: expect.any(String),
        payload: { id: expect.any(String), occurredAt: '2026-12-21T00:00:00.000Z', ...family },
      },
    ]);
    expect(t.events()[0].payload.id).toBe(t.events()[0].idempotencyKey);
    expect(t.stored.size).toBe(0);
  });

  it('stores the event before sending it', async () => {
    const t = setup();

    await runSessionRefreshJob(refresh(), t.env, t.deps);

    expect(t.store.put).toHaveBeenCalledWith(expect.stringContaining(PENDING_EVENT_PREFIX), expect.any(String), {
      expirationTtl: PENDING_EVENT_TTL_SECONDS,
    });
    expect(t.store.put.mock.invocationCallOrder[0]).toBeLessThan(t.backend.mock.invocationCallOrder[1]);
  });

  it('gives the backend 5 seconds per call, well inside the 10-second reuse window', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const t = setup();

    await runSessionRefreshJob(refresh(), t.env, t.deps);

    expect(timeout.mock.calls).toEqual([[5_000], [5_000]]);
    expect(t.backend.mock.calls.map(([, init]) => init?.signal)).toEqual(timeout.mock.results.map(({ value }) => value));
    timeout.mockRestore();
  });

  it('answers the client without waiting for the webhook', async () => {
    let release = (_response: Response): void => {};
    const t = setup({ webhook: () => new Promise<Response>((resolve) => (release = resolve)) });
    const background: Promise<unknown>[] = [];

    const response = await runSessionRefreshJob(refresh(), t.env, { ...t.deps, waitUntil: (work) => background.push(work) });

    expect(response.status).toBe(200);
    expect(t.lines.map((line) => line.event)).toEqual(['session_refresh.request']);
    await vi.waitFor(() => expect(t.events()).toHaveLength(1));
    release(new Response(null, { status: 202 }));
    await Promise.all(background);
    expect(t.stored.size).toBe(0);
  });

  it.each([
    ['the sender is unreachable', () => new Error('connection refused')],
    ['the sender fails', () => new Response(null, { status: 503 })],
    ['the sender is rate limited', () => new Response(null, { status: 429 })],
    ['the service key has expired', () => new Response(null, { status: 401 })],
    ['the backend does not allow the worker address', () => new Response(null, { status: 403 })],
  ])('still returns the tokens and keeps the event when %s', async (_name, webhook) => {
    const t = setup({ webhook });

    const response = await runSessionRefreshJob(refresh(), t.env, t.deps);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(tokens);
    expect(t.stored.size).toBe(1);
    expect(t.lines).toContainEqual(expect.objectContaining({ event: 'session_refresh.webhook', outcome: 'retry', attempt: 'first' }));
  });

  it('still refreshes and sends the event when it cannot be stored', async () => {
    const t = setup();
    t.store.put.mockRejectedValue(new Error('KV down'));

    const response = await runSessionRefreshJob(refresh(), t.env, t.deps);

    expect(response.status).toBe(200);
    expect(t.events()).toHaveLength(1);
    expect(t.lines).toContainEqual(expect.objectContaining({ event: 'session_refresh.event_store', outcome: 'error' }));
  });

  it('reports a reused token that ended the session, and keeps the family from the client', async () => {
    const t = setup({ refresh: () => refusal(401, { reason: 'family_compromised', family }) });

    const response = await runSessionRefreshJob(refresh(), t.env, t.deps);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: {
        code: 'ERR_AUTH_UNAUTHENTICATED',
        message: 'Refresh token refused',
        status: 401,
        details: { reason: 'family_compromised' },
        requestId: 'ray-1',
      },
    });
    expect(t.events()).toMatchObject([{ type: 'session.compromised', merchantId: 'tenant-1', payload: family }]);
  });

  it.each([
    [401, 'not_found'],
    [401, 'expired'],
    [401, 'revoked'],
    [401, 'family_compromised'], // Already ended earlier: the backend names no family.
    [409, 'already_rotated'],
  ])('passes on a %i %s refusal without a webhook', async (status, reason) => {
    const t = setup({ refresh: () => refusal(status, { reason }) });

    const response = await runSessionRefreshJob(refresh(), t.env, t.deps);

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { details: { reason } } });
    expect(t.events()).toEqual([]);
    expect(t.lines).toEqual([expect.objectContaining({ event: 'session_refresh.request', outcome: reason, status })]);
  });

  it('passes on a blocked client address', async () => {
    const t = setup({ refresh: () => Response.json({ error: { message: 'Access denied' } }, { status: 403 }) });

    expect((await runSessionRefreshJob(refresh(), t.env, t.deps)).status).toBe(403);
  });

  it('passes on the backend rate limit with its Retry-After', async () => {
    const t = setup({
      refresh: () => Response.json({ error: { code: 'ERR_RATE_LIMIT_EXCEEDED', message: 'Slow down' } }, { status: 429, headers: { 'Retry-After': '60' } }),
    });

    const response = await runSessionRefreshJob(refresh(), t.env, t.deps);

    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(await response.json()).toMatchObject({ error: { retryAfter: 60 } });
  });

  it.each([
    ['the wrong method', refresh(undefined, { method: 'GET', body: undefined }), 405],
    ['a body that is not JSON', refresh('refresh me'), 400],
    ['a malformed token', refresh({ refreshToken: 'nope' }), 400],
    ['an oversized body', refresh({ refreshToken: OLD_TOKEN, padding: 'x'.repeat(2048) }), 413],
  ])('turns away %s before calling the backend', async (_name, request, status) => {
    const t = setup();

    const response = await runSessionRefreshJob(request, t.env, t.deps);

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code: 'ERR_VALIDATION_FAILED', status, requestId: 'ray-1' } });
    expect(t.backend).not.toHaveBeenCalled();
  });

  it.each([
    ['is unreachable', () => new Error('connection refused'), 502, 'upstream_error'],
    ['fails', () => Response.json({ error: { message: 'relation does not exist' } }, { status: 500 }), 502, 'upstream_error'],
    ['reports a database outage as 400', () => refusalWithoutReason(400), 502, 'upstream_error'],
    ['refuses the service key', () => refusalWithoutReason(401), 502, 'upstream_error'],
    ['answers with a page that is not JSON', () => new Response('<html>', { status: 404 }), 502, 'upstream_error'],
    ['answers without tokens', () => Response.json({ family }), 502, 'upstream_error'],
    ['is too slow', () => Object.assign(new Error('timed out'), { name: 'TimeoutError' }), 504, 'timeout'],
  ])('hides the details and sends no webhook when the backend %s', async (_name, reply, status, outcome) => {
    const t = setup({ refresh: reply });

    const response = await runSessionRefreshJob(refresh(), t.env, t.deps);

    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain('relation');
    expect(t.events()).toEqual([]);
    expect(t.lines).toEqual([expect.objectContaining({ outcome, status })]);
  });

  it('never logs tokens or ids of the user', async () => {
    const t = setup();

    await runSessionRefreshJob(refresh(), t.env, t.deps);

    expect(t.raw).toHaveLength(2);
    for (const secret of [OLD_TOKEN, NEW_TOKEN, tokens.accessToken, 'user-1', 'tenant-1', 'fam-1']) {
      expect(t.raw.join()).not.toContain(secret);
    }
  });
});

describe('session event retry', () => {
  async function withStoredEvent() {
    const t = setup({ webhook: () => new Error('connection refused') });
    await runSessionRefreshJob(refresh(), t.env, t.deps);
    expect(t.stored.size).toBe(1);
    return t;
  }

  it('sends a stored event with the id it was first sent with, then forgets it', async () => {
    const t = await withStoredEvent();
    t.respond.webhook = () => new Response(null, { status: 202 });

    const summary = await retrySessionEvents(t.env, t.deps);

    expect(summary).toEqual({ found: 1, sent: 1, noEndpoint: 0, dropped: 0, waiting: 0, more: false });
    const [first, second] = t.events();
    expect(second).toEqual(first);
    expect(t.stored.size).toBe(0);
    expect(await retrySessionEvents(t.env, t.deps)).toMatchObject({ found: 0 });
    expect(t.events()).toHaveLength(2);
  });

  it('keeps the event while the sender is down', async () => {
    const t = await withStoredEvent();

    expect(await retrySessionEvents(t.env, t.deps)).toMatchObject({ found: 1, sent: 0, waiting: 1 });
    expect(t.stored.size).toBe(1);
  });

  it.each([
    ['the sender already has it', { error: { details: { id: 'whdel_1' } } }, 'duplicate', { sent: 1, noEndpoint: 0 }],
    [
      'the merchant has no endpoint',
      { error: { message: 'No enabled webhook config for merchant' } },
      'no_endpoint',
      { sent: 0, noEndpoint: 1 },
    ],
  ])('stops retrying when %s', async (_name, body, outcome, counts) => {
    const t = await withStoredEvent();
    t.respond.webhook = () => Response.json(body, { status: 409 });

    expect(await retrySessionEvents(t.env, t.deps)).toMatchObject({ ...counts, waiting: 0 });
    expect(t.stored.size).toBe(0);
    expect(t.lines).toContainEqual(expect.objectContaining({ event: 'session_refresh.webhook', outcome, attempt: 'retry' }));
  });

  it('drops an event the sender rejects, and one it cannot read', async () => {
    const t = await withStoredEvent();
    t.stored.set(`${PENDING_EVENT_PREFIX}broken`, '{');
    t.respond.webhook = () => new Response(null, { status: 400 });

    expect(await retrySessionEvents(t.env, t.deps)).toMatchObject({ found: 2, dropped: 2 });
    expect(t.stored.size).toBe(0);
    expect(t.lines.at(-1)).toMatchObject({ event: 'session_refresh.retry_run', dropped: 2 });
  });

  it('sends a limited number of events per run, oldest first', async () => {
    const t = setup();
    for (let i = 0; i < MAX_EVENTS_PER_RUN + 2; i += 1) {
      const id = String(i).padStart(2, '0');
      const event = { id, type: 'session.refreshed', occurredAt: '2026-12-21T00:00:00.000Z', ...family };
      t.stored.set(`${PENDING_EVENT_PREFIX}${id}`, JSON.stringify(event));
    }

    expect(await retrySessionEvents(t.env, t.deps)).toMatchObject({ sent: MAX_EVENTS_PER_RUN, more: true });
    expect([...t.stored.keys()]).toEqual([`${PENDING_EVENT_PREFIX}10`, `${PENDING_EVENT_PREFIX}11`]);
  });

  it('keeps going when one stored event cannot be read from KV', async () => {
    const t = await withStoredEvent();
    await runSessionRefreshJob(refresh(), t.env, t.deps);
    t.store.get.mockRejectedValueOnce(new Error('KV down'));
    t.respond.webhook = () => new Response(null, { status: 202 });

    expect(await retrySessionEvents(t.env, t.deps)).toMatchObject({ found: 2, sent: 1, waiting: 1 });
    expect(t.stored.size).toBe(1);
  });
});
