import { describe, expect, it } from 'vitest';
import {
  fetchQuotaSnapshot,
  formatQuotaSnapshotView,
  type PortalQuotaSnapshot,
} from './quota_snapshot';

const LIVE_SNAPSHOT: PortalQuotaSnapshot = {
  version: 1,
  tenantId: 'org-1',
  capturedAtMs: 1_700_000_000_000,
  windowStartMs: 1_699_996_400_000,
  windowEndMs: 1_700_000_000_000,
  degradationMode: 'live',
  staleAgeMs: 0,
  buckets: [
    {
      metric: 'api.requests',
      limit: 1000,
      used: 450,
      remaining: 550,
      utilizationRatio: 0.45,
      status: 'ok',
    },
  ],
};

describe('developer portal quota snapshot client (#1750)', () => {
  it('renders a live snapshot view model without a degradation banner', async () => {
    const view = await fetchQuotaSnapshot('org-1', {
      fetcher: (async () =>
        new Response(JSON.stringify({ data: LIVE_SNAPSHOT }), { status: 200 })) as typeof fetch,
    });

    expect(view.degraded).toBe(false);
    expect(view.bannerMessage).toBeNull();
    expect(view.buckets[0]).toMatchObject({ metric: 'api.requests', percentUsed: 45, status: 'ok' });
  });

  it('degrades to stale_cache when the API returns 503 and lastKnownGood is fresh', async () => {
    const events: Array<{ event: string; degradationMode: string }> = [];
    const view = await fetchQuotaSnapshot('org-1', {
      lastKnownGood: LIVE_SNAPSHOT,
      now: () => LIVE_SNAPSHOT.capturedAtMs + 30_000,
      onTelemetry: (e) => events.push({ event: e.event, degradationMode: e.degradationMode }),
      fetcher: (async () => new Response('down', { status: 503 })) as typeof fetch,
    });

    expect(view.degraded).toBe(true);
    expect(view.degradationMode).toBe('stale_cache');
    expect(view.bannerMessage).toContain('30s old');
    expect(view.buckets).toHaveLength(1);
    expect(events[0]).toEqual({
      event: 'portal.quota_snapshot.degraded',
      degradationMode: 'stale_cache',
    });
  });

  it('degrades to conservative_fallback on network failure without valid cache', async () => {
    const view = await fetchQuotaSnapshot('org-1', {
      now: () => 1_700_000_000_000,
      fetcher: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });

    expect(view.degraded).toBe(true);
    expect(view.degradationMode).toBe('conservative_fallback');
    expect(view.bannerMessage).toContain('conservative fallback');
    expect(formatQuotaSnapshotView(LIVE_SNAPSHOT).degraded).toBe(false);
  });
});
