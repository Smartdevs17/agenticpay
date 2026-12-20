import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from './index';

function memoryKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    getWithMetadata: async () => ({ value: null, metadata: null }),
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
