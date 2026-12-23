import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { fetchQuotaSnapshot, parseQuotaSnapshot, toQuotaRows, type QuotaSnapshot } from './quota_snapshot';

// The backend's committed v1 example: both sides parse the same document.
const fixture = JSON.parse(
  readFileSync(new URL('../../backend/src/routes/quota_snapshot/quota_snapshot.v1.json', import.meta.url), 'utf8'),
);

function snapshot(): QuotaSnapshot {
  const result = parseQuotaSnapshot(fixture);
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

describe('parseQuotaSnapshot (#1792)', () => {
  it("accepts the backend's v1 example", () => {
    expect(parseQuotaSnapshot(fixture)).toEqual({ ok: true, data: fixture });
  });

  it('drops unknown fields instead of failing', () => {
    const result = parseQuotaSnapshot({ ...fixture, region: 'eu', providers: [{ ...fixture.providers[0], tier: 'gold' }] });
    expect(result.ok).toBe(true);
    expect(result.ok && result.data).not.toHaveProperty('region');
    expect(result.ok && result.data.providers[0]).not.toHaveProperty('tier');
  });

  it('preserves backend partial-availability metadata', () => {
    const result = parseQuotaSnapshot({ ...fixture, degraded: true, unavailableProviders: ['stellar'] });
    expect(result).toMatchObject({
      ok: true,
      data: { degraded: true, unavailableProviders: ['stellar'] },
    });
    expect(parseQuotaSnapshot({ ...fixture, unavailableProviders: ['stellar'] })).toMatchObject({
      ok: false,
      error: 'INVALID_RESPONSE',
    });
  });

  it('refuses other versions explicitly', () => {
    expect(parseQuotaSnapshot({ ...fixture, version: 2 })).toEqual({
      ok: false,
      error: 'UNSUPPORTED_VERSION',
      message: 'quota snapshot version 2 is not supported',
    });
  });

  it('names the first malformed field', () => {
    const bad = { ...fixture, providers: [{ ...fixture.providers[0], hourly: { ...fixture.providers[0].hourly, used: -1 } }] };
    const result = parseQuotaSnapshot(bad);
    expect(result).toMatchObject({ ok: false, error: 'INVALID_RESPONSE' });
    expect(!result.ok && result.message).toContain('providers.0.hourly.used');
    expect(parseQuotaSnapshot(null)).toMatchObject({ ok: false, error: 'INVALID_RESPONSE' });
    expect(parseQuotaSnapshot('snapshot')).toMatchObject({ ok: false, error: 'INVALID_RESPONSE' });
  });
});

describe('fetchQuotaSnapshot', () => {
  const ok = (body: unknown, status = 200) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

  it('calls the snapshot route with the service token and parses the body', async () => {
    const doFetch = ok(fixture);
    const result = await fetchQuotaSnapshot({ baseUrl: 'https://api.example.test/base/', serviceToken: 't0k', fetch: doFetch });
    expect(result).toEqual({ ok: true, data: fixture });
    const [url, init] = doFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.test/api/v1/quota/snapshot');
    expect(init.headers).toMatchObject({ 'x-service-token': 't0k' });
    expect(init.cache).toBe('no-store');
  });

  it('turns transport, status and body failures into values', async () => {
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await fetchQuotaSnapshot({ baseUrl: 'https://x.test', fetch: down })).toMatchObject({ error: 'NETWORK_ERROR' });
    expect(await fetchQuotaSnapshot({ baseUrl: 'https://x.test', fetch: ok({ error: 'x' }, 500) })).toEqual({
      ok: false,
      error: 'UPSTREAM_ERROR',
      message: 'quota snapshot request failed with 500',
    });
    const notJson = vi.fn(async () => new Response('<html>', { status: 200 }));
    expect(await fetchQuotaSnapshot({ baseUrl: 'https://x.test', fetch: notJson })).toMatchObject({ error: 'INVALID_RESPONSE' });
  });

  it('uses an explicit last-known-good snapshot on transient failures and marks it stale', async () => {
    const prior = snapshot();
    const unavailable = vi.fn(async () => new Response('unavailable', { status: 503 }));

    expect(await fetchQuotaSnapshot({ baseUrl: 'https://x.test', fetch: unavailable, fallbackSnapshot: prior })).toEqual({
      ok: true,
      data: prior,
      stale: true,
    });
    expect(await fetchQuotaSnapshot({ baseUrl: 'https://x.test', fetch: unavailable })).toMatchObject({
      ok: false,
      error: 'UPSTREAM_ERROR',
    });
  });

  it('does not hide client errors or caller cancellation behind stale data', async () => {
    const prior = snapshot();
    const unauthorized = vi.fn(async () => new Response('unauthorized', { status: 401 }));
    const controller = new AbortController();
    controller.abort();
    const cancelled = vi.fn(async () => {
      throw new TypeError('aborted');
    });

    expect(await fetchQuotaSnapshot({ baseUrl: 'https://x.test', fetch: unauthorized, fallbackSnapshot: prior })).toMatchObject({
      ok: false,
      error: 'UPSTREAM_ERROR',
    });
    expect(await fetchQuotaSnapshot({
      baseUrl: 'https://x.test',
      fetch: cancelled,
      signal: controller.signal,
      fallbackSnapshot: prior,
    })).toMatchObject({ ok: false, error: 'NETWORK_ERROR' });
  });
});

describe('toQuotaRows', () => {
  it('puts the most urgent providers first and picks the tighter window', () => {
    expect(toQuotaRows(snapshot())).toEqual([
      {
        providerId: 'solana',
        status: 'exhausted',
        statusLabel: 'Exhausted',
        usedPercent: 100,
        tightestWindow: 'hourly',
        resetsAt: '2026-12-19T10:30:00.000Z',
        burst: '0 of 10',
      },
      {
        providerId: 'stellar',
        status: 'near_limit',
        statusLabel: 'Near limit',
        usedPercent: 84,
        tightestWindow: 'hourly',
        resetsAt: '2026-12-19T10:30:00.000Z',
        burst: '25 of 25',
      },
      {
        providerId: 'stripe',
        status: 'ok',
        statusLabel: 'Healthy',
        usedPercent: 1,
        tightestWindow: 'hourly',
        resetsAt: '2026-12-19T10:30:00.000Z',
        burst: '48 of 50',
      },
    ]);
  });

  it('caps overshoot at 100 percent', () => {
    const s = snapshot();
    s.providers[2].daily = { used: 25_000, limit: 20_000, remaining: 0, resetsAt: s.providers[2].daily.resetsAt };
    const row = toQuotaRows(s).find((r) => r.providerId === 'stripe');
    expect(row).toMatchObject({ usedPercent: 100, tightestWindow: 'daily' });
  });
});
