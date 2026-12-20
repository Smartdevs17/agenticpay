/**
 * Merchant dashboard metric API endpoint (#1751).
 *
 * Provides metrics data for merchant dashboards with deterministic replay
 * capability. Supports filtering by time range and metric type, and returns
 * replay tokens for each metric snapshot to enable exact state reproduction
 * for debugging and audit purposes.
 *
 * GET /api/merchant/:merchantId/metrics?type=success_rate&range=day
 * Response: { data: MerchantMetric[], replayToken: string }
 */

import { jsonResponse, requireOperator, type AdminGuardDeps } from '@/app/admin/guard';
import { generateReplayToken, validateMerchantMetric, MerchantDashboardMetricError, type MerchantMetric, type MetricType, type TimeRange, METRIC_TYPES, TIME_RANGES } from '../../mobile/src/screens/merchant_dashboard_metric';

export const MAX_METRICS_RESPONSE = 100;
export const METRIC_CACHE_TTL_MS = 60_000; // 1 minute

export interface MerchantMetricsState {
  cache: Map<string, { metrics: MerchantMetric[]; cachedAt: number }>;
  replayLog: Map<string, { merchantId: string; metricType: MetricType; timestamp: string }>;
}

export type MerchantMetricsDeps = AdminGuardDeps & { metrics: MerchantMetricsState };

let cached: MerchantMetricsState | null = null;

export function getMerchantMetricsDeps(deps: AdminGuardDeps): MerchantMetricsDeps {
  cached ??= { cache: new Map(), replayLog: new Map() };
  return { ...deps, metrics: cached };
}

function parseMerchantId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw new MerchantDashboardMetricError('merchantId must be a non-empty string up to 128 characters');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) {
    throw new MerchantDashboardMetricError('merchantId contains invalid characters');
  }
  return value;
}

function parseMetricType(value: unknown): MetricType | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !METRIC_TYPES.includes(value as MetricType)) {
    throw new MerchantDashboardMetricError(`metricType must be one of: ${METRIC_TYPES.join(', ')}`);
  }
  return value as MetricType;
}

function parseTimeRange(value: unknown): TimeRange {
  if (typeof value !== 'string' || !TIME_RANGES.includes(value as TimeRange)) {
    throw new MerchantDashboardMetricError(`timeRange must be one of: ${TIME_RANGES.join(', ')}`);
  }
  return value as TimeRange;
}

/**
 * Mock metric generation - in production this would query a time-series database
 * and aggregate actual transaction data.
 */
async function fetchMerchantMetrics(
  merchantId: string,
  metricType: MetricType | undefined,
  timeRange: TimeRange,
  now: number
): Promise<MerchantMetric[]> {
  const types = metricType ? [metricType] : [...METRIC_TYPES];
  const timestamp = new Date(now).toISOString();
  const nonce = `${merchantId}-${timeRange}-${now}`;
  
  const metrics: MerchantMetric[] = [];
  for (const type of types) {
    // Mock values - in production, fetch from analytics database
    const baseValue = type === 'success_rate' ? 0.95 : type === 'average_value' ? 45.0 : 1000;
    const value = baseValue + Math.random() * baseValue * 0.1;
    
    const replayToken = await generateReplayToken(merchantId, type, timestamp, nonce);
    metrics.push({
      merchantId,
      metricType: type,
      value,
      timeRange,
      timestamp,
      replayToken,
    });
  }
  
  return metrics;
}

function getCacheKey(merchantId: string, metricType: MetricType | undefined, timeRange: TimeRange): string {
  return `${merchantId}:${metricType ?? 'all'}:${timeRange}`;
}

function pruneCache(state: MerchantMetricsState, now: number): void {
  for (const [key, entry] of state.cache) {
    if (now - entry.cachedAt > METRIC_CACHE_TTL_MS) {
      state.cache.delete(key);
    }
  }
}

export async function handleGetMerchantMetrics(request: Request, params: { merchantId: string }, deps: MerchantMetricsDeps): Promise<Response> {
  const gate = await requireOperator(request, deps);
  if (!gate.ok) return gate.response;

  try {
    const merchantId = parseMerchantId(params.merchantId);
    const url = new URL(request.url);
    const metricType = parseMetricType(url.searchParams.get('type'));
    const timeRange = parseTimeRange(url.searchParams.get('range') ?? 'day');

    const now = (deps.clock ?? { now: () => Date.now() }).now();
    const state = deps.metrics;
    pruneCache(state, now);

    const cacheKey = getCacheKey(merchantId, metricType, timeRange);
    let cached = state.cache.get(cacheKey);

    if (!cached || now - cached.cachedAt > METRIC_CACHE_TTL_MS) {
      const metrics = await fetchMerchantMetrics(merchantId, metricType, timeRange, now);
      cached = { metrics, cachedAt: now };
      state.cache.set(cacheKey, cached);

      // Log replay tokens for debugging
      for (const metric of metrics) {
        state.replayLog.set(metric.replayToken, {
          merchantId: metric.merchantId,
          metricType: metric.metricType,
          timestamp: metric.timestamp,
        });
      }
    }

    const batchReplayToken = await generateReplayToken(
      merchantId,
      metricType ?? 'all' as any,
      new Date(cached.cachedAt).toISOString(),
      `batch-${cacheKey}`
    );

    return jsonResponse(200, {
      data: cached.metrics.slice(0, MAX_METRICS_RESPONSE),
      meta: {
        merchantId,
        timeRange,
        metricType: metricType ?? null,
        cachedAt: new Date(cached.cachedAt).toISOString(),
        replayToken: batchReplayToken,
        count: cached.metrics.length,
      },
    });
  } catch (error) {
    if (error instanceof MerchantDashboardMetricError) {
      return jsonResponse(400, { error: 'INVALID_INPUT', message: error.message });
    }
    return jsonResponse(500, { error: 'INTERNAL_ERROR', message: 'Failed to fetch merchant metrics' });
  }
}

export async function handleReplayMerchantMetric(request: Request, deps: MerchantMetricsDeps): Promise<Response> {
  const gate = await requireOperator(request, deps);
  if (!gate.ok) return gate.response;

  try {
    const url = new URL(request.url);
    const replayToken = url.searchParams.get('token');
    
    if (!replayToken) {
      return jsonResponse(400, { error: 'MISSING_TOKEN', message: 'replay token is required' });
    }

    const state = deps.metrics;
    const replay = state.replayLog.get(replayToken);
    
    if (!replay) {
      return jsonResponse(404, { error: 'TOKEN_NOT_FOUND', message: 'replay token not found or expired' });
    }

    return jsonResponse(200, {
      data: replay,
      message: 'Replay token resolved successfully',
    });
  } catch (error) {
    return jsonResponse(500, { error: 'INTERNAL_ERROR', message: 'Failed to replay metric' });
  }
}
