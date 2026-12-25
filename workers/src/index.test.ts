import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from './index';
import { PENDING_EVENT_PREFIX, WEBHOOK_EVENTS_PATH } from './jobs/session_refresh/index';

function memoryKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    getWithMetadata: async () => ({ value: null, metadata: null }),
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...store.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }),
  } as unknown as KVNamespace;
}

function setup() {
  const backend = vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ data: { status: 'wallet_not_linked' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
  const env = {
    USER_SESSIONS: memoryKv(),
    EDGE_CACHE: memoryKv(),
    JWT_SECRET: 'test-secret',
    API_BASE_URL: 'http://backend.test',
    BACKEND_MTLS: { fetch: backend },
  } as unknown as Env;
  return { env, backend };
}

// The edge only reads the subject and expiry; the backend checks the token itself.
const token = ['e30', btoa(JSON.stringify({ sub: 'user-1', exp: 4_102_444_800 })), 'sig'].join('.');

const request = (method: string, auth = true) =>
  new Request('https://edge.test/api/v1/merchant-dashboard-metric', {
    method,
    headers: {
      'cf-ray': 'ray-edge',
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(method === 'POST' ? { body: JSON.stringify({ action: 'getSummary' }) } : {}),
  });

describe('edge routing for the merchant dashboard metric', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('sends the action to the handler and keeps its no-store and trace id through the edge wrapper', async () => {
    const { env, backend } = setup();

    const response = await worker.fetch(request('POST'), env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { status: 'wallet_not_linked' } });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-trace-id')).toBe('ray-edge');
    expect(backend).toHaveBeenCalledOnce();
    expect(backend.mock.calls[0][0]).toBe('http://backend.test/api/v1/merchant-dashboard-metric');
  });

  it('keeps the handler 405 with its Allow header', async () => {
    const { env, backend } = setup();

    const response = await worker.fetch(request('GET'), env);

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-trace-id')).toBe('ray-edge');
    expect(await response.json()).toMatchObject({ error: { code: 'ERR_VALIDATION_FAILED', requestId: 'ray-edge' } });
    expect(backend).not.toHaveBeenCalled();
  });

  it('turns away callers over the rate limit before the handler runs', async () => {
    const { env, backend } = setup();
    env.EDGE_CACHE = { ...memoryKv(), get: async () => '100' } as unknown as KVNamespace;

    const response = await worker.fetch(request('POST'), env);

    expect(response.status).toBe(429);
    expect(response.headers.get('x-trace-id')).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: 'ERR_RATE_LIMIT_EXCEEDED' } });
    expect(backend).not.toHaveBeenCalled();
  });

  it('turns away callers without a token before the handler runs', async () => {
    const { env, backend } = setup();

    const response = await worker.fetch(request('POST', false), env);

    expect(response.status).toBe(401);
    expect(response.headers.get('x-trace-id')).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: 'ERR_AUTH_UNAUTHENTICATED' } });
    expect(backend).not.toHaveBeenCalled();
  });
});

describe('edge routing for credential vault entry', () => {
  it('allows browser preflight for the required idempotency and request-id headers', async () => {
    const { env, backend } = setup();
    const req = new Request('https://edge.test/api/v1/credential-vault/entries', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://merchant.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, content-type, idempotency-key, x-request-id',
      },
    });

    const response = await worker.fetch(req, env);

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-headers')).toContain('Idempotency-Key');
    expect(response.headers.get('access-control-allow-headers')).toContain('X-Request-Id');
    expect(backend).not.toHaveBeenCalled();
  });

  it('keeps the edge authentication error for the vault non-cacheable', async () => {
    const { env, backend } = setup();
    const req = new Request('https://edge.test/api/v1/credential-vault/availability');

    const response = await worker.fetch(req, env);

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(backend).not.toHaveBeenCalled();
  });

  it('forwards authenticated, idempotent entry requests and preserves no-store', async () => {
    const { env, backend } = setup();
    backend.mockImplementation(async () => new Response(
      JSON.stringify({ data: { id: 'entry-1', replayed: false } }),
      { status: 201, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Request-Id': 'backend-request-456' } },
    ));
    const body = JSON.stringify({
      provider: 'stripe',
      name: 'secret_key',
      kind: 'secret_key',
      value: 'test-secret-value-123',
    });
    const req = new Request('https://edge.test/api/v1/credential-vault/entries', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'entry-key-00000001',
        'X-Request-Id': 'request-123',
      },
      body,
    });

    const response = await worker.fetch(req, env);

    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-request-id')).toBe('backend-request-456');
    expect(backend).toHaveBeenCalledOnce();
    const [, init] = backend.mock.calls[0];
    const forwarded = new Headers(init?.headers);
    expect(forwarded.get('authorization')).toBe(`Bearer ${token}`);
    expect(forwarded.get('idempotency-key')).toBe('entry-key-00000001');
    expect(forwarded.get('x-request-id')).toBe('request-123');
    expect(await new Response(init?.body ?? null).text()).toBe(body);
  });
});

describe('edge routing for session refresh', () => {
  const family = { familyId: 'fam-1', userId: 'user-1', tenantId: 'tenant-1' };
  const refresh = (path = '/api/v1/auth/refresh') =>
    new Request(`https://edge.test${path}`, {
      method: 'POST',
      headers: { 'cf-ray': 'ray-edge', Authorization: 'Bearer expired' },
      body: JSON.stringify({ refreshToken: 'a'.repeat(64) }),
    });

  function setupRefresh() {
    const { env, backend } = setup();
    backend.mockImplementation(async (url: string) =>
      url.endsWith('/auth/refresh')
        ? Response.json({
            accessToken: 'a.b.c',
            accessTokenExpiresAt: '2026-12-21T00:15:00.000Z',
            refreshToken: 'b'.repeat(64),
            refreshTokenExpiresAt: '2026-12-28T00:00:00.000Z',
            family,
          })
        : new Response(null, { status: 202 }),
    );
    const background: Promise<unknown>[] = [];
    const ctx = { waitUntil: (work: Promise<unknown>) => background.push(work) } as unknown as ExecutionContext;
    const webhooks = () => backend.mock.calls.filter(([url]) => url.endsWith(WEBHOOK_EVENTS_PATH));
    return { env, backend, ctx, background, webhooks };
  }

  beforeEach(() => {
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('refreshes without a valid access token and leaves the webhook to waitUntil', async () => {
    const { env, ctx, background, webhooks } = setupRefresh();

    const response = await worker.fetch(refresh(), env, ctx);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(background).toHaveLength(1);
    await Promise.all(background);
    expect(webhooks()).toHaveLength(1);
  });

  it.each([
    '/api/v1/auth/refresh/',
    '/api/v1/Auth/REFRESH',
    '/api/auth/refresh',
  ])('runs the job for %s, which the backend serves too', async (path) => {
    const { env, ctx, background, webhooks } = setupRefresh();

    const response = await worker.fetch(refresh(path), env, ctx);

    expect(await response.json()).not.toHaveProperty('family');
    await Promise.all(background);
    expect(webhooks()).toHaveLength(1);
  });

  it('still applies the edge rate limit', async () => {
    const { env, backend, ctx } = setupRefresh();
    env.EDGE_CACHE = { ...memoryKv(), get: async () => '100' } as unknown as KVNamespace;

    const response = await worker.fetch(refresh(), env, ctx);

    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: { retryAfter: expect.any(Number) } });
    expect(backend).not.toHaveBeenCalled();
  });

  it('answers 500 without spending the token when KV is down', async () => {
    const { env, backend, ctx } = setupRefresh();
    const down = async () => {
      throw new Error('KV unavailable');
    };
    env.EDGE_CACHE = { ...memoryKv(), get: down, put: down } as unknown as KVNamespace;

    expect((await worker.fetch(refresh(), env, ctx)).status).toBe(500);
    expect(backend).not.toHaveBeenCalled();
  });

  it('sends stored events from the cron', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env, ctx, background, webhooks } = setupRefresh();
    const event = { id: 'evt-1', type: 'session.refreshed', occurredAt: '2026-12-21T00:00:00.000Z', ...family };
    await env.EDGE_CACHE.put(`${PENDING_EVENT_PREFIX}1`, JSON.stringify(event));

    await worker.scheduled({} as ScheduledEvent, env, ctx);
    await Promise.all(background);

    expect(webhooks()).toHaveLength(1);
    expect(JSON.parse(String(webhooks()[0][1]?.body))).toMatchObject({ idempotencyKey: 'evt-1', merchantId: 'tenant-1' });
    expect(await env.EDGE_CACHE.get(`${PENDING_EVENT_PREFIX}1`)).toBeNull();
  });
});
