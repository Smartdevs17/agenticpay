import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CONSERVATIVE_BUCKETS,
  QuotaSnapshotError,
  QuotaSnapshotService,
  type QuotaSnapshotTelemetryEvent,
} from './index';

describe('QuotaSnapshotService — graceful degradation (#1750)', () => {
  it('returns a live snapshot and records telemetry and trace attributes', async () => {
    let now = 1_700_000_000_000;
    const events: QuotaSnapshotTelemetryEvent[] = [];
    const traces: Array<{ name: string; attributes: Record<string, string | number | boolean> }> = [];

    const service = new QuotaSnapshotService({
      now: () => now,
      onEvent: (e) => events.push(e),
      onTrace: (s) => traces.push({ name: s.name, attributes: s.attributes }),
      fetchLive: async () => ({
        windowStartMs: now - 10_000,
        windowEndMs: now + 50_000,
        buckets: [
          { metric: 'api.requests', limit: 1000, used: 850 },
          { metric: 'payments.volume_minor', limit: 500_000, used: 500_000 },
        ],
      }),
    });

    const snap = await service.getSnapshot('tenant-alpha', { traceId: 'trace-1' });
    expect(snap.degradationMode).toBe('live');
    expect(snap.staleAgeMs).toBe(0);
    expect(snap.buckets[0]).toMatchObject({ remaining: 150, status: 'warning' });
    expect(snap.buckets[1]).toMatchObject({ remaining: 0, status: 'exceeded' });
    expect(service.getCounters().liveHits).toBe(1);
    expect(events[0]).toMatchObject({ event: 'quota_snapshot.live', traceId: 'trace-1' });
    expect(traces[0].attributes).toMatchObject({ degraded: false, bucketCount: 2 });
  });

  it('falls back to stale cache within maxStaleAgeMs and then conservative fallback once expired', async () => {
    let now = 1_700_000_000_000;
    let shouldFail = false;

    const service = new QuotaSnapshotService({
      now: () => now,
      maxStaleAgeMs: 60_000,
      failureThreshold: 10,
      fetchLive: async () => {
        if (shouldFail) throw new Error('redis cluster unavailable');
        return {
          windowStartMs: now,
          windowEndMs: now + 3_600_000,
          buckets: [{ metric: 'api.requests', limit: 500, used: 120 }],
        };
      },
    });

    const live = await service.getSnapshot('tenant-a');
    expect(live.degradationMode).toBe('live');

    // Upstream fails 20s later -> serves stale_cache
    shouldFail = true;
    now += 20_000;
    const stale = await service.getSnapshot('tenant-a');
    expect(stale.degradationMode).toBe('stale_cache');
    expect(stale.staleAgeMs).toBe(20_000);
    expect(stale.degradedReason).toContain('redis cluster unavailable');
    expect(stale.buckets[0].used).toBe(120);

    // Upstream still failing after maxStaleAgeMs -> drops to conservative_fallback
    now += 50_000; // total 70s > 60s
    const fallback = await service.getSnapshot('tenant-a');
    expect(fallback.degradationMode).toBe('conservative_fallback');
    expect(fallback.buckets).toHaveLength(DEFAULT_CONSERVATIVE_BUCKETS.length);
    expect(service.getCounters()).toMatchObject({
      liveHits: 1,
      staleCacheHits: 1,
      conservativeFallbacks: 1,
      upstreamErrors: 2,
    });
  });

  it('opens circuit breaker after failureThreshold and recovers after cooldown', async () => {
    let now = 1_700_000_000_000;
    let healthy = false;
    const fetchLive = vi.fn().mockImplementation(async () => {
      if (!healthy) throw new Error('upstream 503');
      return {
        windowStartMs: now,
        windowEndMs: now + 60_000,
        buckets: [{ metric: 'api.requests', limit: 200, used: 10 }],
      };
    });

    const service = new QuotaSnapshotService({
      now: () => now,
      failureThreshold: 2,
      circuitCooldownMs: 30_000,
      fetchLive,
    });

    await service.getSnapshot('tenant-cb');
    await service.getSnapshot('tenant-cb');
    expect(service.isCircuitOpen()).toBe(true);
    expect(service.getCounters().circuitOpens).toBe(1);

    // Calls during cooldown short-circuit without calling fetchLive
    const shortCircuited = await service.getSnapshot('tenant-cb');
    expect(shortCircuited.degradationMode).toBe('conservative_fallback');
    expect(shortCircuited.degradedReason).toBe('circuit_open');
    expect(fetchLive).toHaveBeenCalledTimes(2);

    // After cooldown expires and upstream recovers, circuit closes
    now += 31_000;
    healthy = true;
    const recovered = await service.getSnapshot('tenant-cb');
    expect(recovered.degradationMode).toBe('live');
    expect(service.isCircuitOpen()).toBe(false);
    expect(fetchLive).toHaveBeenCalledTimes(3);
  });

  it('degrades gracefully when upstream fetch exceeds timeoutMs', async () => {
    vi.useFakeTimers();
    try {
      const service = new QuotaSnapshotService({
        timeoutMs: 250,
        fetchLive: () => new Promise(() => {}),
      });

      const promise = service.getSnapshot('tenant-slow');
      await vi.advanceTimersByTimeAsync(250);
      const snap = await promise;
      expect(snap.degradationMode).toBe('conservative_fallback');
      expect(snap.degradedReason).toContain('timed out after 250ms');
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed on invalid tenant identifiers', async () => {
    const service = new QuotaSnapshotService({
      fetchLive: async () => ({
        windowStartMs: 0,
        windowEndMs: 1_000,
        buckets: [],
      }),
    });

    await expect(service.getSnapshot('')).rejects.toThrow(QuotaSnapshotError);
    await expect(service.getSnapshot('bad/tenant')).rejects.toThrow(QuotaSnapshotError);
  });
});
