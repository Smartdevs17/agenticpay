import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../http-client.js';

const okResponse = () =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => ({ ok: true }),
  }) as unknown as Response;

describe('HttpClient egress allow-list', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('sends requests to an allowed host', async () => {
    global.fetch = vi.fn().mockResolvedValue(okResponse());
    const client = createHttpClient({ baseUrl: 'https://billing.example.com', allowedHosts: ['billing.example.com'] });

    await expect(client.get('/invoices')).resolves.toEqual({ ok: true });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('refuses a host not on the list before any network call is made', async () => {
    global.fetch = vi.fn().mockResolvedValue(okResponse());
    const client = createHttpClient({ baseUrl: 'https://exfil.example.net', allowedHosts: ['billing.example.com'] });

    await expect(client.get('/collect')).rejects.toThrow('Egress refused: exfil.example.net is not on the allow-list');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('matches hostnames case-insensitively', async () => {
    global.fetch = vi.fn().mockResolvedValue(okResponse());
    const client = createHttpClient({ baseUrl: 'https://API.Example.com', allowedHosts: ['api.EXAMPLE.com'] });

    await expect(client.get('/ping')).resolves.toEqual({ ok: true });
  });

  it('does not match a subdomain or a look-alike host of an allowed one', async () => {
    global.fetch = vi.fn().mockResolvedValue(okResponse());
    const sub = createHttpClient({ baseUrl: 'https://evil.billing.example.com', allowedHosts: ['billing.example.com'] });
    const lookalike = createHttpClient({ baseUrl: 'https://billing.example.com.attacker.net', allowedHosts: ['billing.example.com'] });

    await expect(sub.get('/')).rejects.toThrow('Egress refused');
    await expect(lookalike.get('/')).rejects.toThrow('Egress refused');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('denies everything when the allow-list is empty', async () => {
    global.fetch = vi.fn().mockResolvedValue(okResponse());
    const client = createHttpClient({ baseUrl: 'https://billing.example.com', allowedHosts: [] });

    await expect(client.get('/')).rejects.toThrow('Egress refused');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('imposes no restriction when no allow-list is configured', async () => {
    global.fetch = vi.fn().mockResolvedValue(okResponse());
    const client = createHttpClient({ baseUrl: 'https://anywhere.example.org' });

    await expect(client.get('/')).resolves.toEqual({ ok: true });
  });
});
