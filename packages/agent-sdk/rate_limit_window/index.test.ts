import { describe, expect, it } from 'vitest';
import {
  InMemoryRateLimitWindowStore,
  SlidingRateLimitWindow,
  createRateLimitWindowEvents,
  type RateLimitWindowStore,
} from './index.js';

describe('packages/agent-sdk/rate_limit_window (#1731)', () => {
  it('returns 207 partial_failure when a batch mixes allowed, throttled, invalid, and store-degraded keys', async () => {
    let now = 1_700_000_000_000;
    const inner = new InMemoryRateLimitWindowStore();
    const flakyStore: RateLimitWindowStore = {
      async consume(key, cost, limit, windowMs, ts) {
        if (key === 'tenant:broken') throw new Error('redis shard timeout');
        return inner.consume(key, cost, limit, windowMs, ts);
      },
      inspect: (key, limit, windowMs, ts) => inner.inspect(key, limit, windowMs, ts),
    };

    const events = createRateLimitWindowEvents(() => {});
    const limiter = new SlidingRateLimitWindow({
      policy: { windowMs: 60_000, limit: 2, onStoreError: 'fail_closed' },
      store: flakyStore,
      events,
      nowMs: () => now,
    });

    // Exhaust tenant:hot with 2 units
    const warm = await limiter.evaluateBatch([
      { itemId: 'w1', key: 'tenant:hot', cost: 2 },
    ]);
    expect(warm.outcome).toBe('allowed');
    expect(warm.httpStatus).toBe(200);

    // Mixed batch: healthy allowed, hot throttled, broken degraded, bad cost invalid
    const mixed = await limiter.evaluateBatch(
      [
        { itemId: 'i_ok', key: 'tenant:cool', cost: 1 },
        { itemId: 'i_hot', key: 'tenant:hot', cost: 1 },
        { itemId: 'i_err', key: 'tenant:broken', cost: 1 },
        { itemId: 'i_bad', key: 'tenant:cool', cost: 99 },
      ],
      'corr_mix',
    );

    expect(mixed.outcome).toBe('partial_failure');
    expect(mixed.httpStatus).toBe(207);
    expect(mixed.allowedCount).toBe(1);
    expect(mixed.throttledCount).toBe(1);
    expect(mixed.degradedCount).toBe(1);
    expect(mixed.invalidCount).toBe(1);
    expect(mixed.retryableItemIds).toEqual(['i_hot', 'i_err']);

    // Advance past sliding window -> tenant:hot recovers
    now += 61_000;
    const recovered = await limiter.evaluateBatch([
      { itemId: 'i_hot_retry', key: 'tenant:hot', cost: 1 },
    ]);
    expect(recovered.outcome).toBe('allowed');
    expect(recovered.results[0]?.remaining).toBe(1);
    expect(events.snapshot()['rate_limit_window.batch_evaluated']).toBe(3);
  });

  it('supports fail_open degraded mode and returns 429 when all items are throttled', async () => {
    const failingStore: RateLimitWindowStore = {
      async consume() {
        throw new Error('store down');
      },
      async inspect() {
        throw new Error('store down');
      },
    };

    const openLimiter = new SlidingRateLimitWindow({
      policy: { windowMs: 10_000, limit: 5, onStoreError: 'fail_open' },
      store: failingStore,
    });
    const res = await openLimiter.evaluateBatch([{ itemId: 'a1', key: 'k1' }]);
    expect(res.outcome).toBe('allowed');
    expect(res.results[0]?.degraded).toBe(true);

    const closedLimiter = new SlidingRateLimitWindow({
      policy: { windowMs: 10_000, limit: 1 },
    });
    await closedLimiter.evaluateBatch([{ itemId: 'x1', key: 'k_one' }]);
    const throttled = await closedLimiter.evaluateBatch([{ itemId: 'x2', key: 'k_one' }]);
    expect(throttled.outcome).toBe('throttled');
    expect(throttled.httpStatus).toBe(429);
    expect(throttled.results[0]?.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });
});
