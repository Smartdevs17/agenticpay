/**
 * Developer portal quota snapshot client & graceful degradation view model (#1750).
 *
 * Fetches tenant quota snapshots from the backend API and falls back cleanly
 * to the last known good snapshot (`stale_cache`) or a conservative portal
 * banner (`conservative_fallback`) whenever the API returns an error, times
 * out, or responds with malformed JSON.
 */

export type PortalQuotaDegradationMode = 'live' | 'stale_cache' | 'conservative_fallback';

export interface PortalQuotaBucket {
  metric: string;
  limit: number;
  used: number;
  remaining: number;
  utilizationRatio: number;
  status: 'ok' | 'warning' | 'exceeded';
}

export interface PortalQuotaSnapshot {
  version: 1;
  tenantId: string;
  capturedAtMs: number;
  windowStartMs: number;
  windowEndMs: number;
  degradationMode: PortalQuotaDegradationMode;
  staleAgeMs: number;
  degradedReason?: string;
  buckets: readonly PortalQuotaBucket[];
}

export interface PortalQuotaViewModel {
  tenantId: string;
  degraded: boolean;
  degradationMode: PortalQuotaDegradationMode;
  bannerMessage: string | null;
  buckets: ReadonlyArray<{
    metric: string;
    used: number;
    limit: number;
    remaining: number;
    percentUsed: number;
    status: 'ok' | 'warning' | 'exceeded';
  }>;
}

export interface FetchQuotaSnapshotOptions {
  baseUrl?: string;
  fetcher?: typeof fetch;
  lastKnownGood?: PortalQuotaSnapshot | null;
  maxStaleAgeMs?: number;
  now?: () => number;
  onTelemetry?: (event: {
    event: 'portal.quota_snapshot.loaded' | 'portal.quota_snapshot.degraded';
    tenantId: string;
    degradationMode: PortalQuotaDegradationMode;
    reason?: string;
  }) => void;
}

const DEFAULT_PORTAL_MAX_STALE_MS = 5 * 60_000;
const FALLBACK_WINDOW_MS = 60 * 60_000;

function isValidSnapshot(value: unknown): value is PortalQuotaSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.version === 1 &&
    typeof v.tenantId === 'string' &&
    typeof v.capturedAtMs === 'number' &&
    Array.isArray(v.buckets) &&
    (v.degradationMode === 'live' ||
      v.degradationMode === 'stale_cache' ||
      v.degradationMode === 'conservative_fallback')
  );
}

export function formatQuotaSnapshotView(snapshot: PortalQuotaSnapshot): PortalQuotaViewModel {
  const degraded = snapshot.degradationMode !== 'live';
  const bannerMessage =
    snapshot.degradationMode === 'stale_cache'
      ? `Showing cached quota usage (${Math.round(snapshot.staleAgeMs / 1000)}s old) while live telemetry recovers.`
      : snapshot.degradationMode === 'conservative_fallback'
        ? 'Live quota telemetry is temporarily unavailable; displaying conservative fallback limits.'
        : null;

  return {
    tenantId: snapshot.tenantId,
    degraded,
    degradationMode: snapshot.degradationMode,
    bannerMessage,
    buckets: snapshot.buckets.map((bucket) => ({
      metric: bucket.metric,
      used: bucket.used,
      limit: bucket.limit,
      remaining: bucket.remaining,
      percentUsed: Math.round(bucket.utilizationRatio * 100),
      status: bucket.status,
    })),
  };
}

export async function fetchQuotaSnapshot(
  tenantId: string,
  options: FetchQuotaSnapshotOptions = {},
): Promise<PortalQuotaViewModel> {
  const base = (options.baseUrl ?? '/api/v1/quotas').replace(/\/+$/, '');
  const now = options.now ?? (() => Date.now());
  const maxStaleAgeMs = options.maxStaleAgeMs ?? DEFAULT_PORTAL_MAX_STALE_MS;

  let reason = '';
  try {
    const response = await (options.fetcher ?? fetch)(
      `${base}/${encodeURIComponent(tenantId)}/snapshot`,
      { method: 'GET', cache: 'no-store', headers: { Accept: 'application/json' } },
    );

    if (response.ok) {
      const payload = (await response.json()) as { data?: unknown } | unknown;
      const candidate =
        typeof payload === 'object' && payload !== null && 'data' in payload
          ? (payload as { data: unknown }).data
          : payload;
      if (isValidSnapshot(candidate)) {
        options.onTelemetry?.({
          event:
            candidate.degradationMode === 'live'
              ? 'portal.quota_snapshot.loaded'
              : 'portal.quota_snapshot.degraded',
          tenantId,
          degradationMode: candidate.degradationMode,
          reason: candidate.degradedReason,
        });
        return formatQuotaSnapshotView(candidate);
      }
      reason = 'invalid_snapshot_payload';
    } else {
      reason = `http_${response.status}`;
    }
  } catch (err) {
    reason = err instanceof Error ? err.message : String(err);
  }

  const nowMs = now();
  const cached = options.lastKnownGood;
  if (cached && cached.tenantId === tenantId && nowMs - cached.capturedAtMs <= maxStaleAgeMs) {
    const staleSnapshot: PortalQuotaSnapshot = {
      ...cached,
      degradationMode: 'stale_cache',
      staleAgeMs: Math.max(0, nowMs - cached.capturedAtMs),
      degradedReason: reason,
    };
    options.onTelemetry?.({
      event: 'portal.quota_snapshot.degraded',
      tenantId,
      degradationMode: 'stale_cache',
      reason,
    });
    return formatQuotaSnapshotView(staleSnapshot);
  }

  const fallbackSnapshot: PortalQuotaSnapshot = {
    version: 1,
    tenantId,
    capturedAtMs: nowMs,
    windowStartMs: nowMs,
    windowEndMs: nowMs + FALLBACK_WINDOW_MS,
    degradationMode: 'conservative_fallback',
    staleAgeMs: 0,
    degradedReason: reason,
    buckets: [],
  };
  options.onTelemetry?.({
    event: 'portal.quota_snapshot.degraded',
    tenantId,
    degradationMode: 'conservative_fallback',
    reason,
  });
  return formatQuotaSnapshotView(fallbackSnapshot);
}
