import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleCredentialVaultEntry } from './index';

const env = { API_BASE_URL: 'https://backend.test' };

afterEach(() => {
  vi.unstubAllGlobals();
});

function request(path: string, method = 'POST', headers: Record<string, string> = {}, body?: string) {
  return new Request(`https://edge.test${path}`, {
    method,
    headers: { authorization: 'Bearer user-access-token', 'content-type': 'application/json', ...headers },
    ...(body !== undefined ? { body } : {}),
  });
}

describe('credential vault edge handler', () => {
  it('forwards the user bearer token, idempotency key, request id and body to the backend', async () => {
    const fetchMock = vi.fn(async (_input: string | Request, _init?: RequestInit) =>
      Response.json({ data: { id: 'entry-1', replayed: false } }, { status: 201 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const body = JSON.stringify({ provider: 'stripe', name: 'secret_key', kind: 'secret_key', value: 'secret-value-123' });
    const req = request('/api/v1/credential-vault/entries', 'POST', {
      'idempotency-key': 'entry-key-00000001',
      'x-request-id': 'request-123',
      'cf-connecting-ip': '203.0.113.10',
    }, body);

    const response = await handleCredentialVaultEntry(
      req, env, new URL(req.url), 'user-1',
    );

    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://backend.test/api/v1/credential-vault/entries');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer user-access-token');
    expect(headers.get('idempotency-key')).toBe('entry-key-00000001');
    expect(headers.get('x-request-id')).toBe('request-123');
    expect(headers.get('x-real-ip')).toBe('203.0.113.10');
    expect(await new Response(init?.body ?? null).text()).toBe(body);
  });

  it('proxies availability as GET and never makes the response cacheable', async () => {
    const fetchMock = vi.fn(async (_input: string | Request, _init?: RequestInit) => Response.json({ data: { enabled: false } }));
    vi.stubGlobal('fetch', fetchMock);
    const req = request('/api/v1/credential-vault/availability', 'GET');

    const response = await handleCredentialVaultEntry(req, env, new URL(req.url), 'user-1');

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(fetchMock.mock.calls[0][1]?.method).toBe('GET');
  });

  it('rejects missing authentication without contacting the backend', async () => {
    const fetchMock = vi.fn(async (_input: string | Request, _init?: RequestInit) => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    const req = new Request('https://edge.test/api/v1/credential-vault/availability');

    const response = await handleCredentialVaultEntry(req, env, new URL(req.url), null);

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects unsupported methods and unknown vault paths', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const wrongMethod = request('/api/v1/credential-vault/entries', 'GET');
    const wrongPath = request('/api/v1/credential-vault/other', 'GET');

    expect((await handleCredentialVaultEntry(wrongMethod, env, new URL(wrongMethod.url), 'user-1')).status).toBe(405);
    expect((await handleCredentialVaultEntry(wrongPath, env, new URL(wrongPath.url), 'user-1')).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails closed with a non-cacheable response when the backend is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_input: string | Request, _init?: RequestInit) => { throw new Error('backend unavailable'); }));
    const req = request('/api/v1/credential-vault/entries');

    const response = await handleCredentialVaultEntry(req, env, new URL(req.url), 'user-1');

    expect(response.status).toBe(502);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: { code: 'CREDENTIAL_VAULT_UNAVAILABLE' } });
  });
});
