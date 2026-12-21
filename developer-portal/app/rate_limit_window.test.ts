import { describe, expect, it } from 'vitest';
import { SlidingRateLimitWindow } from '../../packages/agent-sdk/rate_limit_window/index.js';
import {
  evaluateRateLimitBatch,
  inspectRateLimitWindow,
  type RateLimitPortalDeps,
} from './rate_limit_window.js';

describe('developer-portal rate_limit_window API (#1731)', () => {
  it('returns 207 partial_failure with rate-limit headers and exposes window inspection', async () => {
    const limiter = new SlidingRateLimitWindow({
      policy: { windowMs: 60_000, limit: 2 },
      nowMs: () => 1_700_000_000_000,
    });
    const deps: RateLimitPortalDeps = {
      limiter,
      authenticate: async () => ({ id: 'op_1', role: 'operator' }),
    };

    const res = await evaluateRateLimitBatch(
      new Request('https://portal.local/api/rate-limit-window/evaluate', {
        method: 'POST',
        headers: { 'x-trace-id': 'tr_rl_1' },
        body: JSON.stringify({
          items: [
            { itemId: 'a1', key: 'tenant:alpha', cost: 2 },
            { itemId: 'a2', key: 'tenant:alpha', cost: 1 },
          ],
        }),
      }),
      deps,
    );

    expect(res.status).toBe(207);
    expect(res.headers.get('x-ratelimit-limit')).toBe('2');
    expect(res.headers.get('retry-after')).toBe('60');
    const body = (await res.json()) as { outcome: string; allowedCount: number; throttledCount: number; retryableItemIds: string[] };
    expect(body).toMatchObject({
      outcome: 'partial_failure',
      allowedCount: 1,
      throttledCount: 1,
      retryableItemIds: ['a2'],
    });

    const inspectRes = await inspectRateLimitWindow(
      new Request('https://portal.local/api/rate-limit-window?key=tenant:alpha'),
      deps,
    );
    expect(inspectRes.status).toBe(200);
    expect(await inspectRes.json()).toMatchObject({ key: 'tenant:alpha', used: 2, remaining: 0 });
  });

  it('rejects unauthenticated requests and malformed bodies', async () => {
    const limiter = new SlidingRateLimitWindow({ policy: { windowMs: 60_000, limit: 5 } });
    const anonDeps: RateLimitPortalDeps = { limiter, authenticate: async () => null };
    expect(
      (await evaluateRateLimitBatch(new Request('https://portal.local/api/rate-limit-window/evaluate', { method: 'POST', body: '{}' }), anonDeps)).status,
    ).toBe(401);

    const authDeps: RateLimitPortalDeps = { limiter, authenticate: async () => ({ id: 'op_1', role: 'operator' }) };
    expect(
      (await evaluateRateLimitBatch(new Request('https://portal.local/api/rate-limit-window/evaluate', { method: 'POST', body: '{bad' }), authDeps)).status,
    ).toBe(400);
  });
});
