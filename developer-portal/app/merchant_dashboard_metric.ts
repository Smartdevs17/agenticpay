/**
 * Merchant dashboard metric API endpoints (#1751, #1709).
 *
 * Provides both:
 * 1. Operator dashboard metric endpoints with deterministic replay (#1751):
 *    - GET /api/merchant/:merchantId/metrics?type=success_rate&range=day
 *    - GET /api/merchant/metrics/replay?token=<replayToken>
 * 2. Public API v1 merchant dashboard metric endpoints (#1709):
 *    - GET  /api/v1/merchants/:merchantId/metrics?type=...&range=...&limit=...&cursor=...
 *    - POST /api/v1/merchants/:merchantId/metrics/events
 *    - GET  /api/v1/merchants/metrics/replay?token=<replayToken>
 *
 * Backed by `PublicMerchantDashboardMetricService` so metric values, trends,
 * and replay tokens are deterministic and tenant-isolated.
 */

import { jsonResponse, requireOperator, type AdminGuardDeps } from './admin/guard';
import {
  generateReplayToken,
  MerchantDashboardMetricError,
  type MerchantMetric,
  type MetricType,
  type TimeRange,
  METRIC_TYPES,
  TIME_RANGES,
} from '../../mobile/src/screens/merchant_dashboard_metric';
import {
  createPublicMerchantDashboardMetricService,
  MerchantDashboardMetricApiError,
  PUBLIC_API_VERSION,
  PublicMerchantDashboardMetricService,
  type IngestEventResult,
  type MerchantTransactionEventInput,
  type PublicApiAuthContext,
  type PublicApiMetricType,
  type PublicApiTimeRange,
  type PublicMerchantSummary,
  type PublicMetricsPage,
  type PublicMetricsQuery,
  type ReplaySnapshotRecord,
} from '../../backend/src/services/merchant_dashboard_metric/index';

export const MAX_METRICS_RESPONSE = 100;
export const METRIC_CACHE_TTL_MS = 60_000; // 1 minute

export interface MerchantMetricsState {
  cache: Map<string, { metrics: MerchantMetric[]; cachedAt: number }>;
  replayLog: Map<string, { merchantId: string; metricType: MetricType; timestamp: string }>;
}

export type MerchantMetricsDeps = AdminGuardDeps & {
  metrics: MerchantMetricsState;
  publicMetricService?: PublicMerchantDashboardMetricService;
};

export interface PublicApiMerchantMetricsDeps {
  readonly service: PublicMerchantDashboardMetricService;
  readonly resolveApiKey: (
    apiKey: string,
  ) => PublicApiAuthContext | null | Promise<PublicApiAuthContext | null>;
}

let cached: MerchantMetricsState | null = null;
let sharedPublicService: PublicMerchantDashboardMetricService | null = null;

export function getSharedPublicMerchantMetricService(): PublicMerchantDashboardMetricService {
  sharedPublicService ??= createPublicMerchantDashboardMetricService({
    cacheTtlMs: METRIC_CACHE_TTL_MS,
  });
  return sharedPublicService;
}

export function getMerchantMetricsDeps(deps: AdminGuardDeps): MerchantMetricsDeps {
  cached ??= { cache: new Map(), replayLog: new Map() };
  return {
    ...deps,
    metrics: cached,
    publicMetricService: getSharedPublicMerchantMetricService(),
  };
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
 * Deterministic metric computation wired to PublicMerchantDashboardMetricService.
 */
async function fetchMerchantMetrics(
  merchantId: string,
  metricType: MetricType | undefined,
  timeRange: TimeRange,
  now: number,
  service?: PublicMerchantDashboardMetricService,
): Promise<MerchantMetric[]> {
  const types = metricType ? [metricType] : [...METRIC_TYPES];
  const timestamp = new Date(now).toISOString();
  const nonce = `${merchantId}-${timeRange}-${now}`;

  const activeService = service ?? getSharedPublicMerchantMetricService();
  const operatorAuth: PublicApiAuthContext = {
    apiKeyId: 'operator-internal',
    tenantId: 'operator-default',
    scopes: ['metrics:read', 'metrics:replay'],
    allowedMerchantIds: ['*'],
  };
  const page = activeService.queryPublicMetrics(operatorAuth, {
    merchantId,
    metricType,
    timeRange,
    limit: MAX_METRICS_RESPONSE,
  });

  const byType = new Map(page.data.map((m) => [m.metricType, m]));
  const metrics: MerchantMetric[] = [];
  for (const type of types) {
    const computed = byType.get(type);
    const value = computed ? computed.value : 0;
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

export async function handleGetMerchantMetrics(
  request: Request,
  params: { merchantId: string },
  deps: MerchantMetricsDeps,
): Promise<Response> {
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
    let cachedEntry = state.cache.get(cacheKey);

    if (!cachedEntry || now - cachedEntry.cachedAt > METRIC_CACHE_TTL_MS) {
      const metrics = await fetchMerchantMetrics(
        merchantId,
        metricType,
        timeRange,
        now,
        deps.publicMetricService,
      );
      cachedEntry = { metrics, cachedAt: now };
      state.cache.set(cacheKey, cachedEntry);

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
      (metricType ?? 'all') as MetricType,
      new Date(cachedEntry.cachedAt).toISOString(),
      `batch-${cacheKey}`,
    );

    return jsonResponse(200, {
      data: cachedEntry.metrics.slice(0, MAX_METRICS_RESPONSE),
      meta: {
        merchantId,
        timeRange,
        metricType: metricType ?? null,
        cachedAt: new Date(cachedEntry.cachedAt).toISOString(),
        replayToken: batchReplayToken,
        count: cachedEntry.metrics.length,
      },
    });
  } catch (error) {
    if (error instanceof MerchantDashboardMetricError) {
      return jsonResponse(400, { error: 'INVALID_INPUT', message: error.message });
    }
    return jsonResponse(500, { error: 'INTERNAL_ERROR', message: 'Failed to fetch merchant metrics' });
  }
}

export async function handleReplayMerchantMetric(
  request: Request,
  deps: MerchantMetricsDeps,
): Promise<Response> {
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
  } catch {
    return jsonResponse(500, { error: 'INTERNAL_ERROR', message: 'Failed to replay metric' });
  }
}

// ---------------------------------------------------------------------------
// Public API v1 Handlers & Developer Portal Client (Issue #1709)
// ---------------------------------------------------------------------------

function extractApiKey(request: Request): string | null {
  const headerKey = request.headers.get('x-api-key')?.trim();
  if (headerKey) return headerKey;
  const authHeader = request.headers.get('authorization')?.trim();
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    return token.length > 0 ? token : null;
  }
  return null;
}

function publicJsonResponse(
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-api-version': PUBLIC_API_VERSION,
      ...extraHeaders,
    },
  });
}

function mapApiError(error: unknown, fallbackMessage: string): Response {
  if (error instanceof MerchantDashboardMetricApiError) {
    return publicJsonResponse(error.statusCode, {
      error: error.code,
      message: error.message,
    });
  }
  return publicJsonResponse(500, {
    error: 'INTERNAL_ERROR',
    message: fallbackMessage,
  });
}

async function authenticatePublicRequest(
  request: Request,
  deps: PublicApiMerchantMetricsDeps,
): Promise<{ ok: true; auth: PublicApiAuthContext } | { ok: false; response: Response }> {
  const apiKey = extractApiKey(request);
  if (!apiKey) {
    return {
      ok: false,
      response: publicJsonResponse(401, {
        error: 'UNAUTHORIZED',
        message: 'Missing API key (provide x-api-key or Authorization: Bearer <key>)',
      }),
    };
  }
  const auth = await deps.resolveApiKey(apiKey);
  if (!auth) {
    return {
      ok: false,
      response: publicJsonResponse(401, {
        error: 'UNAUTHORIZED',
        message: 'Invalid or revoked API key',
      }),
    };
  }
  return { ok: true, auth };
}

/**
 * GET /api/v1/merchants/:merchantId/metrics
 */
export async function handlePublicApiGetMerchantMetrics(
  request: Request,
  params: { merchantId: string },
  deps: PublicApiMerchantMetricsDeps,
): Promise<Response> {
  const gate = await authenticatePublicRequest(request, deps);
  if (!gate.ok) return gate.response;

  try {
    const url = new URL(request.url);
    const limitParam = url.searchParams.get('limit');
    const page = deps.service.queryPublicMetrics(gate.auth, {
      merchantId: params.merchantId,
      metricType: (url.searchParams.get('type') ?? undefined) as PublicApiMetricType | undefined,
      timeRange: (url.searchParams.get('range') ?? undefined) as PublicApiTimeRange | undefined,
      limit: limitParam !== null ? Number(limitParam) : undefined,
      cursor: url.searchParams.get('cursor') ?? undefined,
      bypassCache: url.searchParams.get('refresh') === 'true',
    });

    return publicJsonResponse(200, page, {
      'x-replay-token': page.meta.replayToken,
      'x-cache': page.meta.cached ? 'HIT' : 'MISS',
    });
  } catch (error) {
    return mapApiError(error, 'Failed to query public merchant metrics');
  }
}

/**
 * POST /api/v1/merchants/:merchantId/metrics/events
 */
export async function handlePublicApiIngestMerchantEvent(
  request: Request,
  params: { merchantId: string },
  deps: PublicApiMerchantMetricsDeps,
): Promise<Response> {
  const gate = await authenticatePublicRequest(request, deps);
  if (!gate.ok) return gate.response;

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return publicJsonResponse(400, {
      error: 'INVALID_INPUT',
      message: 'Request body must be valid JSON',
    });
  }

  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return publicJsonResponse(400, {
      error: 'INVALID_INPUT',
      message: 'Request body must be a JSON object',
    });
  }

  try {
    const body = payload as Omit<MerchantTransactionEventInput, 'merchantId'>;
    const result = deps.service.recordTransactionEvent(gate.auth, {
      ...body,
      merchantId: params.merchantId,
    });
    return publicJsonResponse(result.replayed ? 200 : 201, {
      version: PUBLIC_API_VERSION,
      data: result,
    });
  } catch (error) {
    return mapApiError(error, 'Failed to record merchant metric event');
  }
}

/**
 * GET /api/v1/merchants/metrics/replay?token=<replayToken>
 */
export async function handlePublicApiReplayMerchantMetric(
  request: Request,
  deps: PublicApiMerchantMetricsDeps,
): Promise<Response> {
  const gate = await authenticatePublicRequest(request, deps);
  if (!gate.ok) return gate.response;

  try {
    const url = new URL(request.url);
    const token = url.searchParams.get('token');
    if (!token) {
      return publicJsonResponse(400, {
        error: 'INVALID_INPUT',
        message: 'token query parameter is required',
      });
    }

    const snapshot = deps.service.resolveReplaySnapshot(gate.auth, token);
    return publicJsonResponse(200, {
      version: PUBLIC_API_VERSION,
      data: snapshot,
    });
  } catch (error) {
    return mapApiError(error, 'Failed to resolve merchant metric replay token');
  }
}

export interface PublicMerchantMetricsPortalClient {
  readonly listMetrics: (query: PublicMetricsQuery) => PublicMetricsPage;
  readonly getSummary: (merchantId: string, timeRange?: PublicApiTimeRange) => PublicMerchantSummary;
  readonly recordEvent: (event: MerchantTransactionEventInput) => IngestEventResult;
  readonly replay: (token: string) => ReplaySnapshotRecord;
}

export function createPublicMerchantMetricsPortalClient(
  service: PublicMerchantDashboardMetricService,
  auth: PublicApiAuthContext,
): PublicMerchantMetricsPortalClient {
  return {
    listMetrics: (query) => service.queryPublicMetrics(auth, query),
    getSummary: (merchantId, timeRange) => service.getPublicSummary(auth, merchantId, timeRange),
    recordEvent: (event) => service.recordTransactionEvent(auth, event),
    replay: (token) => service.resolveReplaySnapshot(auth, token),
  };
}
