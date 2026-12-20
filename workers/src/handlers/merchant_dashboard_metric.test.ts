import { describe, expect, it, vi } from 'vitest';
import { handleMerchantDashboardMetric, type MerchantDashboardMetricEnv } from './merchant_dashboard_metric';

const URL_PATH = 'https://edge.test/api/v1/merchant-dashboard-metric';

function setup(respond?: (url: string, init: RequestInit) => Promise<Response>) {
  const fetcher = vi.fn(
    respond ?? (async () => new Response(JSON.stringify({ data: { status: 'wallet_not_linked' } }), { status: 200 })),
  );
  const env: MerchantDashboardMetricEnv = { API_BASE_URL: 'http://backend.test/', BACKEND_MTLS: { fetch: fetcher } };
  const lines: string[] = [];
  let clock = 1_000;
  const options = { log: (line: string) => lines.push(line), now: () => (clock += 5) };
  return { env, fetcher, options, logged: () => lines.map((line) => JSON.parse(line)) };
}

const post = (body: string | undefined, headers: Record<string, string> = {}) =>
  new Request(URL_PATH, { method: 'POST', headers: { 'cf-ray': 'ray-123', ...headers }, body });

describe('merchant dashboard metric edge handler', () => {
  it('forwards a valid action with the caller credentials, address, trace id and applied defaults', async () => {
    const { env, fetcher, options, logged } = setup();

    const response = await handleMerchantDashboardMetric(
      post(JSON.stringify({ action: 'getRevenueSeries' }), { Authorization: 'Bearer user-token', 'cf-connecting-ip': '203.0.113.7' }),
      env,
      options,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { status: 'wallet_not_linked' } });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-trace-id')).toBe('ray-123');

    const [url, init] = fetcher.mock.calls[0];
    expect(url).toBe('http://backend.test/api/v1/merchant-dashboard-metric');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ action: 'getRevenueSeries', months: 6 }));
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer user-token');
    expect(headers.get('x-trace-id')).toBe('ray-123');
    expect(headers.get('x-forwarded-for')).toBe('203.0.113.7');
    expect(headers.get('x-real-ip')).toBe('203.0.113.7');

    expect(logged()).toEqual([
      {
        event: 'merchant_dashboard_metric.action',
        action: 'getRevenueSeries',
        outcome: 'ok',
        status: 200,
        durationMs: 5,
        traceId: 'ray-123',
      },
    ]);
  });

  it('rejects methods other than POST', async () => {
    const { env, fetcher, options, logged } = setup();

    const response = await handleMerchantDashboardMetric(new Request(URL_PATH), env, options);

    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ error: { code: 'ERR_VALIDATION_FAILED', status: 405 } });
    expect(fetcher).not.toHaveBeenCalled();
    expect(logged()[0]).toMatchObject({ action: 'unknown', outcome: 'invalid', status: 405 });
  });

  it('rejects bodies over the size limit', async () => {
    const { env, fetcher, options } = setup();

    const response = await handleMerchantDashboardMetric(
      post(JSON.stringify({ action: 'getSummary', padding: 'x'.repeat(9_000) })),
      env,
      options,
    );

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: 'ERR_VALIDATION_FAILED', status: 413 } });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty body', undefined],
    ['malformed JSON', '{"action":'],
  ])('rejects %s', async (_label, body) => {
    const { env, fetcher, options } = setup();

    const response = await handleMerchantDashboardMetric(post(body), env, options);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'ERR_VALIDATION_FAILED', message: 'Request body must be JSON' } });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects requests that do not match the contract, listing the issues', async () => {
    const { env, fetcher, options } = setup();

    const response = await handleMerchantDashboardMetric(
      post(JSON.stringify({ action: 'getRevenueSeries', months: 0 })),
      env,
      options,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'ERR_VALIDATION_FAILED',
        status: 400,
        requestId: 'ray-123',
        details: [{ path: 'months', message: expect.any(String) }],
      },
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('passes backend errors through unchanged', async () => {
    const backendError = { error: { code: 'ERR_RESOURCE_NOT_FOUND', message: 'Merchant not found', status: 404 } };
    const { env, options, logged } = setup(async () => new Response(JSON.stringify(backendError), { status: 404 }));

    const response = await handleMerchantDashboardMetric(post(JSON.stringify({ action: 'getSummary' })), env, options);

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(backendError);
    expect(logged()[0]).toMatchObject({ action: 'getSummary', outcome: 'upstream_error', status: 404 });
  });

  it('answers 502 when the backend cannot be reached', async () => {
    const { env, options, logged } = setup(async () => {
      throw new TypeError('connection refused');
    });

    const response = await handleMerchantDashboardMetric(post(JSON.stringify({ action: 'getSummary' })), env, options);

    expect(response.status).toBe(502);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ error: { code: 'ERR_INTERNAL', status: 502, requestId: 'ray-123' } });
    expect(logged()[0]).toMatchObject({ outcome: 'upstream_error', status: 502 });
  });

  it('answers 504 when the backend does not respond in time', async () => {
    const { env, options, logged } = setup(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );

    const response = await handleMerchantDashboardMetric(post(JSON.stringify({ action: 'getSummary' })), env, {
      ...options,
      timeoutMs: 20,
    });

    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ error: { code: 'ERR_INTERNAL', status: 504 } });
    expect(logged()[0]).toMatchObject({ outcome: 'timeout', status: 504 });
  });

  it('gives the backend 5 seconds by default', async () => {
    const { env, options } = setup();
    const timeout = vi.spyOn(AbortSignal, 'timeout');

    try {
      await handleMerchantDashboardMetric(post(JSON.stringify({ action: 'getSummary' })), env, {
        log: options.log,
      });

      expect(timeout).toHaveBeenCalledWith(5_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it('creates a trace id when Cloudflare did not supply one', async () => {
    const { env, options } = setup();

    const response = await handleMerchantDashboardMetric(
      new Request(URL_PATH, { method: 'POST', body: JSON.stringify({ action: 'getSummary' }) }),
      env,
      options,
    );

    expect(response.headers.get('x-trace-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('keeps credentials and amounts out of the log line', async () => {
    const { env, options, logged } = setup(
      async () => new Response(JSON.stringify({ data: { status: 'ready', totalEarnings: [{ currency: 'XLM', amount: '9.00000000' }] } })),
    );

    await handleMerchantDashboardMetric(
      post(JSON.stringify({ action: 'getSummary' }), { Authorization: 'Bearer secret-token' }),
      env,
      options,
    );

    expect(JSON.stringify(logged())).not.toMatch(/secret-token|9\.0+/);
  });

  it('logs at a console level that matches the outcome by default', async () => {
    const { env } = setup(async () => {
      throw new TypeError('connection refused');
    });
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const plain = vi.spyOn(console, 'log');

    try {
      await handleMerchantDashboardMetric(new Request(URL_PATH), env);
      await handleMerchantDashboardMetric(post(JSON.stringify({ action: 'getSummary' })), env);

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"outcome":"invalid"'));
      expect(error).toHaveBeenCalledWith(expect.stringContaining('"outcome":"upstream_error"'));
      expect(info).not.toHaveBeenCalled();
      expect(plain).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
