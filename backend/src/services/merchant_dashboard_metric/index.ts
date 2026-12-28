/**
 * Public API Merchant Dashboard Metric Service (Issue #1709).
 *
 * Wires merchant dashboard metrics under the public API with:
 * - Strict input validation and tenant/merchant-scoped API key authorization
 * - Idempotent transaction event ingestion with conflict detection
 * - Deterministic metric aggregation across time windows (hour/day/week/month)
 * - Cursor-paginated public API query envelopes and TTL-bounded caching
 * - Deterministic SHA-256 replay tokens for audit & debugging reproduction
 * - Structured observability hooks (logs, metric counters, trace spans)
 */

import { createHash } from 'node:crypto';

export const PUBLIC_API_VERSION = '2026-12-01' as const;

export const PUBLIC_API_METRIC_TYPES = [
  'transaction_volume',
  'success_rate',
  'average_value',
  'failed_transactions',
  'gross_volume_usd',
  'refund_rate',
] as const;

export type PublicApiMetricType = (typeof PUBLIC_API_METRIC_TYPES)[number];

export const PUBLIC_API_TIME_RANGES = ['hour', 'day', 'week', 'month'] as const;
export type PublicApiTimeRange = (typeof PUBLIC_API_TIME_RANGES)[number];

export type PublicApiScope = 'metrics:read' | 'metrics:write' | 'metrics:replay';

export type TransactionEventStatus = 'succeeded' | 'failed' | 'refunded';

export const MAX_PUBLIC_METRICS_LIMIT = 100;
export const DEFAULT_PUBLIC_METRICS_LIMIT = 20;
export const DEFAULT_CACHE_TTL_MS = 60_000;
export const DEFAULT_MAX_REPLAY_ENTRIES = 10_000;

const TIME_RANGE_WINDOW_MS: Record<PublicApiTimeRange, number> = {
  hour: 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
  week: 7 * 24 * 60 * 60 * 1000,
  month: 30 * 24 * 60 * 60 * 1000,
};

export interface PublicApiAuthContext {
  readonly apiKeyId: string;
  readonly tenantId: string;
  readonly scopes: readonly PublicApiScope[];
  /**
   * Explicit allow-list of merchant IDs this API key may access.
   * Use `['*']` for tenant-wide keys (still isolated by `tenantId`).
   */
  readonly allowedMerchantIds: readonly string[];
}

export interface MerchantTransactionEventInput {
  readonly eventId: string;
  readonly merchantId: string;
  readonly amountUsd: number;
  readonly currency?: string;
  readonly status: TransactionEventStatus;
  readonly occurredAt: string;
}

export interface StoredMerchantTransactionEvent extends MerchantTransactionEventInput {
  readonly tenantId: string;
  readonly currency: string;
  readonly occurredAtMs: number;
  readonly fingerprint: string;
}

export interface PublicMerchantMetric {
  readonly merchantId: string;
  readonly metricType: PublicApiMetricType;
  readonly value: number;
  readonly previousValue: number;
  readonly trend: 'up' | 'down' | 'stable';
  readonly percentChange: number;
  readonly timeRange: PublicApiTimeRange;
  readonly sampleSize: number;
  readonly timestamp: string;
  readonly replayToken: string;
}

export interface PublicMetricsQuery {
  readonly merchantId: string;
  readonly metricType?: PublicApiMetricType;
  readonly timeRange?: PublicApiTimeRange;
  readonly limit?: number;
  readonly cursor?: string;
  readonly bypassCache?: boolean;
}

export interface PublicMetricsPage {
  readonly version: typeof PUBLIC_API_VERSION;
  readonly data: readonly PublicMerchantMetric[];
  readonly meta: {
    readonly merchantId: string;
    readonly tenantId: string;
    readonly timeRange: PublicApiTimeRange;
    readonly metricType: PublicApiMetricType | null;
    readonly cached: boolean;
    readonly cachedAt: string;
    readonly replayToken: string;
    readonly count: number;
    readonly nextCursor: string | null;
  };
}

export interface PublicMerchantSummary {
  readonly version: typeof PUBLIC_API_VERSION;
  readonly merchantId: string;
  readonly tenantId: string;
  readonly timeRange: PublicApiTimeRange;
  readonly totals: {
    readonly totalTransactions: number;
    readonly succeededTransactions: number;
    readonly failedTransactions: number;
    readonly refundedTransactions: number;
    readonly grossVolumeUsd: number;
    readonly successRate: number;
    readonly averageValueUsd: number;
    readonly refundRate: number;
  };
  readonly metrics: readonly PublicMerchantMetric[];
  readonly replayToken: string;
  readonly generatedAt: string;
}

export interface ReplaySnapshotRecord {
  readonly replayToken: string;
  readonly tenantId: string;
  readonly merchantId: string;
  readonly metricType: PublicApiMetricType | 'all';
  readonly timeRange: PublicApiTimeRange;
  readonly timestamp: string;
  readonly metrics: readonly PublicMerchantMetric[];
}

export interface IngestEventResult {
  readonly recorded: boolean;
  readonly replayed: boolean;
  readonly eventId: string;
  readonly merchantId: string;
}

export interface MetricLogEvent {
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly timestamp: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface MetricObservation {
  readonly name: string;
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

export interface TraceSpanRecord {
  readonly traceId: string;
  readonly operation: string;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

export interface MerchantDashboardMetricObservability {
  onLog?: (entry: MetricLogEvent) => void;
  onMetric?: (metric: MetricObservation) => void;
  onTrace?: (span: TraceSpanRecord) => void;
}

export interface ObservabilityCounters {
  readonly queriesTotal: number;
  readonly cacheHitsTotal: number;
  readonly cacheMissesTotal: number;
  readonly eventsIngestedTotal: number;
  readonly eventsReplayedTotal: number;
  readonly replayLookupsTotal: number;
  readonly authDenialsTotal: number;
  readonly validationErrorsTotal: number;
}

export interface PublicMerchantDashboardMetricServiceOptions {
  readonly clock?: { now: () => number };
  readonly cacheTtlMs?: number;
  readonly maxReplayEntries?: number;
  readonly observability?: MerchantDashboardMetricObservability;
}

export type PublicMetricErrorCode =
  | 'INVALID_INPUT'
  | 'UNAUTHORIZED'
  | 'INSUFFICIENT_SCOPE'
  | 'MERCHANT_ACCESS_DENIED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'REPLAY_TOKEN_NOT_FOUND';

export class MerchantDashboardMetricApiError extends Error {
  readonly statusCode: number;
  readonly code: PublicMetricErrorCode;

  constructor(statusCode: number, code: PublicMetricErrorCode, message: string) {
    super(message);
    this.name = 'MerchantDashboardMetricApiError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const MERCHANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const EVENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const REPLAY_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;

export function validatePublicMerchantId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw new MerchantDashboardMetricApiError(
      400,
      'INVALID_INPUT',
      'merchantId must be a non-empty string up to 128 characters',
    );
  }
  if (!MERCHANT_ID_PATTERN.test(value)) {
    throw new MerchantDashboardMetricApiError(
      400,
      'INVALID_INPUT',
      'merchantId contains invalid characters',
    );
  }
  return value;
}

export function validatePublicMetricType(value: unknown): PublicApiMetricType | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !PUBLIC_API_METRIC_TYPES.includes(value as PublicApiMetricType)) {
    throw new MerchantDashboardMetricApiError(
      400,
      'INVALID_INPUT',
      `metricType must be one of: ${PUBLIC_API_METRIC_TYPES.join(', ')}`,
    );
  }
  return value as PublicApiMetricType;
}

export function validatePublicTimeRange(value: unknown): PublicApiTimeRange {
  if (value === undefined || value === null || value === '') return 'day';
  if (typeof value !== 'string' || !PUBLIC_API_TIME_RANGES.includes(value as PublicApiTimeRange)) {
    throw new MerchantDashboardMetricApiError(
      400,
      'INVALID_INPUT',
      `timeRange must be one of: ${PUBLIC_API_TIME_RANGES.join(', ')}`,
    );
  }
  return value as PublicApiTimeRange;
}

export function validateLimit(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_PUBLIC_METRICS_LIMIT;
  const parsed = typeof value === 'string' ? Number(value) : value;
  if (
    typeof parsed !== 'number' ||
    !Number.isInteger(parsed) ||
    parsed < 1 ||
    parsed > MAX_PUBLIC_METRICS_LIMIT
  ) {
    throw new MerchantDashboardMetricApiError(
      400,
      'INVALID_INPUT',
      `limit must be an integer between 1 and ${MAX_PUBLIC_METRICS_LIMIT}`,
    );
  }
  return parsed;
}

export function decodeMetricCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as { offset?: unknown };
    if (typeof parsed.offset !== 'number' || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
      throw new Error('Invalid offset');
    }
    return parsed.offset;
  } catch {
    throw new MerchantDashboardMetricApiError(400, 'INVALID_INPUT', 'cursor is malformed');
  }
}

export function encodeMetricCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

export function computeDeterministicReplayToken(
  tenantId: string,
  merchantId: string,
  metricType: PublicApiMetricType | 'all',
  timeRange: PublicApiTimeRange,
  timestamp: string,
  nonce: string,
): string {
  const payload = `${tenantId}:${merchantId}:${metricType}:${timeRange}:${timestamp}:${nonce}`;
  return createHash('sha256').update(payload, 'utf8').digest('base64url');
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function computeTrend(
  current: number,
  previous: number,
): { trend: 'up' | 'down' | 'stable'; percentChange: number } {
  if (previous === 0) {
    if (current === 0) return { trend: 'stable', percentChange: 0 };
    return { trend: 'up', percentChange: 100 };
  }
  const deltaPct = ((current - previous) / previous) * 100;
  if (Math.abs(deltaPct) < 0.1) return { trend: 'stable', percentChange: 0 };
  return {
    trend: deltaPct > 0 ? 'up' : 'down',
    percentChange: round4(Math.abs(deltaPct)),
  };
}

function eventFingerprint(input: {
  merchantId: string;
  amountUsd: number;
  currency: string;
  status: TransactionEventStatus;
  occurredAt: string;
}): string {
  return createHash('sha256')
    .update(
      `${input.merchantId}|${input.amountUsd}|${input.currency}|${input.status}|${input.occurredAt}`,
      'utf8',
    )
    .digest('hex');
}

interface WindowAggregates {
  total: number;
  succeeded: number;
  failed: number;
  refunded: number;
  grossVolumeUsd: number;
  successRate: number;
  averageValueUsd: number;
  refundRate: number;
}

function aggregateWindow(events: readonly StoredMerchantTransactionEvent[]): WindowAggregates {
  const total = events.length;
  let succeeded = 0;
  let failed = 0;
  let refunded = 0;
  let grossVolumeUsd = 0;

  for (const ev of events) {
    if (ev.status === 'succeeded') {
      succeeded += 1;
      grossVolumeUsd += ev.amountUsd;
    } else if (ev.status === 'failed') {
      failed += 1;
    } else if (ev.status === 'refunded') {
      refunded += 1;
    }
  }

  const successRate = total > 0 ? round4(succeeded / total) : 0;
  const averageValueUsd = succeeded > 0 ? round4(grossVolumeUsd / succeeded) : 0;
  const refundRate = total > 0 ? round4(refunded / total) : 0;

  return {
    total,
    succeeded,
    failed,
    refunded,
    grossVolumeUsd: round4(grossVolumeUsd),
    successRate,
    averageValueUsd,
    refundRate,
  };
}

function metricValueFromAggregate(type: PublicApiMetricType, agg: WindowAggregates): number {
  switch (type) {
    case 'transaction_volume':
      return agg.total;
    case 'success_rate':
      return agg.successRate;
    case 'average_value':
      return agg.averageValueUsd;
    case 'failed_transactions':
      return agg.failed;
    case 'gross_volume_usd':
      return agg.grossVolumeUsd;
    case 'refund_rate':
      return agg.refundRate;
  }
}

interface CacheEntry {
  readonly metrics: readonly PublicMerchantMetric[];
  readonly totals: WindowAggregates;
  readonly cachedAt: number;
  readonly batchReplayToken: string;
}

export class PublicMerchantDashboardMetricService {
  private readonly clock: { now: () => number };
  private readonly cacheTtlMs: number;
  private readonly maxReplayEntries: number;
  private readonly observability?: MerchantDashboardMetricObservability;

  /** tenantId:merchantId -> events */
  private readonly eventsByMerchant = new Map<string, StoredMerchantTransactionEvent[]>();
  /** tenantId:merchantId:eventId -> stored event */
  private readonly eventIndex = new Map<string, StoredMerchantTransactionEvent>();
  /** tenantId:merchantId:metricType:timeRange -> cache entry */
  private readonly cache = new Map<string, CacheEntry>();
  /** replayToken -> snapshot */
  private readonly replayStore = new Map<string, ReplaySnapshotRecord>();

  private counters = {
    queriesTotal: 0,
    cacheHitsTotal: 0,
    cacheMissesTotal: 0,
    eventsIngestedTotal: 0,
    eventsReplayedTotal: 0,
    replayLookupsTotal: 0,
    authDenialsTotal: 0,
    validationErrorsTotal: 0,
  };

  constructor(options: PublicMerchantDashboardMetricServiceOptions = {}) {
    this.clock = options.clock ?? { now: () => Date.now() };
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.maxReplayEntries = options.maxReplayEntries ?? DEFAULT_MAX_REPLAY_ENTRIES;
    this.observability = options.observability;
  }

  private emitLog(level: 'info' | 'warn' | 'error', event: string, fields: Record<string, unknown>): void {
    this.observability?.onLog?.({
      level,
      event,
      timestamp: new Date(this.clock.now()).toISOString(),
      fields,
    });
  }

  private emitMetric(name: string, value: number, tags: Record<string, string>): void {
    this.observability?.onMetric?.({ name, value, tags });
  }

  private emitTrace(
    operation: string,
    startedAt: number,
    status: 'ok' | 'error',
    attributes: Record<string, string | number | boolean>,
  ): void {
    const durationMs = Math.max(0, this.clock.now() - startedAt);
    const traceId = createHash('sha256')
      .update(`${operation}:${startedAt}:${durationMs}:${JSON.stringify(attributes)}`, 'utf8')
      .digest('hex')
      .slice(0, 32);
    this.observability?.onTrace?.({
      traceId,
      operation,
      durationMs,
      status,
      attributes,
    });
  }

  private assertAuthorized(
    auth: PublicApiAuthContext,
    requiredScope: PublicApiScope,
    merchantId?: string,
  ): void {
    if (!auth || !auth.apiKeyId || !auth.tenantId) {
      this.counters.authDenialsTotal += 1;
      this.emitLog('warn', 'merchant_dashboard_metric.auth_denied', { reason: 'missing_auth' });
      throw new MerchantDashboardMetricApiError(401, 'UNAUTHORIZED', 'Valid API key context is required');
    }

    if (!auth.scopes.includes(requiredScope)) {
      this.counters.authDenialsTotal += 1;
      this.emitLog('warn', 'merchant_dashboard_metric.auth_denied', {
        apiKeyId: auth.apiKeyId,
        tenantId: auth.tenantId,
        requiredScope,
        reason: 'insufficient_scope',
      });
      this.emitMetric('merchant_dashboard_metric.auth_denied', 1, {
        tenantId: auth.tenantId,
        reason: 'insufficient_scope',
      });
      throw new MerchantDashboardMetricApiError(
        403,
        'INSUFFICIENT_SCOPE',
        `API key lacks required scope: ${requiredScope}`,
      );
    }

    if (merchantId !== undefined) {
      const allowed =
        auth.allowedMerchantIds.includes('*') || auth.allowedMerchantIds.includes(merchantId);
      if (!allowed) {
        this.counters.authDenialsTotal += 1;
        this.emitLog('warn', 'merchant_dashboard_metric.auth_denied', {
          apiKeyId: auth.apiKeyId,
          tenantId: auth.tenantId,
          merchantId,
          reason: 'merchant_access_denied',
        });
        this.emitMetric('merchant_dashboard_metric.auth_denied', 1, {
          tenantId: auth.tenantId,
          reason: 'merchant_access_denied',
        });
        throw new MerchantDashboardMetricApiError(
          403,
          'MERCHANT_ACCESS_DENIED',
          `API key is not authorized for merchant '${merchantId}'`,
        );
      }
    }
  }

  private invalidateMerchantCache(tenantId: string, merchantId: string): void {
    const prefix = `${tenantId}:${merchantId}:`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  private storeReplaySnapshot(record: ReplaySnapshotRecord): void {
    if (this.replayStore.size >= this.maxReplayEntries) {
      const oldestKey = this.replayStore.keys().next().value;
      if (oldestKey !== undefined) {
        this.replayStore.delete(oldestKey);
      }
    }
    this.replayStore.set(record.replayToken, record);
  }

  recordTransactionEvent(
    auth: PublicApiAuthContext,
    input: MerchantTransactionEventInput,
  ): IngestEventResult {
    const startedAt = this.clock.now();
    try {
      const merchantId = validatePublicMerchantId(input.merchantId);
      this.assertAuthorized(auth, 'metrics:write', merchantId);

      if (typeof input.eventId !== 'string' || !EVENT_ID_PATTERN.test(input.eventId)) {
        throw new MerchantDashboardMetricApiError(
          400,
          'INVALID_INPUT',
          'eventId must be 1-128 alphanumeric/._:- characters',
        );
      }
      if (typeof input.amountUsd !== 'number' || !Number.isFinite(input.amountUsd) || input.amountUsd < 0) {
        throw new MerchantDashboardMetricApiError(
          400,
          'INVALID_INPUT',
          'amountUsd must be a non-negative finite number',
        );
      }
      const currency = (input.currency ?? 'USD').toUpperCase();
      if (!CURRENCY_PATTERN.test(currency)) {
        throw new MerchantDashboardMetricApiError(
          400,
          'INVALID_INPUT',
          'currency must be a 3-letter ISO-4217 code',
        );
      }
      if (input.status !== 'succeeded' && input.status !== 'failed' && input.status !== 'refunded') {
        throw new MerchantDashboardMetricApiError(
          400,
          'INVALID_INPUT',
          'status must be one of: succeeded, failed, refunded',
        );
      }
      const occurredAtMs = Date.parse(input.occurredAt);
      if (typeof input.occurredAt !== 'string' || Number.isNaN(occurredAtMs)) {
        throw new MerchantDashboardMetricApiError(
          400,
          'INVALID_INPUT',
          'occurredAt must be a valid ISO-8601 timestamp',
        );
      }

      const fp = eventFingerprint({
        merchantId,
        amountUsd: input.amountUsd,
        currency,
        status: input.status,
        occurredAt: input.occurredAt,
      });
      const idempKey = `${auth.tenantId}:${merchantId}:${input.eventId}`;
      const existing = this.eventIndex.get(idempKey);

      if (existing) {
        if (existing.fingerprint !== fp) {
          throw new MerchantDashboardMetricApiError(
            409,
            'IDEMPOTENCY_CONFLICT',
            `Event '${input.eventId}' was already recorded with a different payload`,
          );
        }
        this.counters.eventsReplayedTotal += 1;
        this.emitLog('info', 'merchant_dashboard_metric.event_replayed', {
          tenantId: auth.tenantId,
          merchantId,
          eventId: input.eventId,
        });
        this.emitTrace('merchant_dashboard_metric.recordTransactionEvent', startedAt, 'ok', {
          tenantId: auth.tenantId,
          merchantId,
          replayed: true,
        });
        return { recorded: false, replayed: true, eventId: input.eventId, merchantId };
      }

      const stored: StoredMerchantTransactionEvent = {
        eventId: input.eventId,
        merchantId,
        tenantId: auth.tenantId,
        amountUsd: input.amountUsd,
        currency,
        status: input.status,
        occurredAt: input.occurredAt,
        occurredAtMs,
        fingerprint: fp,
      };

      const bucketKey = `${auth.tenantId}:${merchantId}`;
      const list = this.eventsByMerchant.get(bucketKey) ?? [];
      list.push(stored);
      this.eventsByMerchant.set(bucketKey, list);
      this.eventIndex.set(idempKey, stored);

      this.invalidateMerchantCache(auth.tenantId, merchantId);

      this.counters.eventsIngestedTotal += 1;
      this.emitLog('info', 'merchant_dashboard_metric.ingested', {
        tenantId: auth.tenantId,
        merchantId,
        eventId: input.eventId,
        status: input.status,
      });
      this.emitMetric('merchant_dashboard_metric.events_ingested', 1, {
        tenantId: auth.tenantId,
        merchantId,
        status: input.status,
      });
      this.emitTrace('merchant_dashboard_metric.recordTransactionEvent', startedAt, 'ok', {
        tenantId: auth.tenantId,
        merchantId,
        replayed: false,
      });

      return { recorded: true, replayed: false, eventId: input.eventId, merchantId };
    } catch (error) {
      if (error instanceof MerchantDashboardMetricApiError && error.code === 'INVALID_INPUT') {
        this.counters.validationErrorsTotal += 1;
      }
      this.emitTrace('merchant_dashboard_metric.recordTransactionEvent', startedAt, 'error', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      throw error;
    }
  }

  private computeSnapshot(
    tenantId: string,
    merchantId: string,
    metricType: PublicApiMetricType | undefined,
    timeRange: PublicApiTimeRange,
    now: number,
  ): CacheEntry {
    const windowMs = TIME_RANGE_WINDOW_MS[timeRange];
    const currentStart = now - windowMs;
    const previousStart = currentStart - windowMs;

    const bucketKey = `${tenantId}:${merchantId}`;
    const allEvents = this.eventsByMerchant.get(bucketKey) ?? [];

    const currentEvents = allEvents.filter((e) => e.occurredAtMs > currentStart && e.occurredAtMs <= now);
    const previousEvents = allEvents.filter(
      (e) => e.occurredAtMs > previousStart && e.occurredAtMs <= currentStart,
    );

    const currentAgg = aggregateWindow(currentEvents);
    const previousAgg = aggregateWindow(previousEvents);

    const types: readonly PublicApiMetricType[] = metricType ? [metricType] : PUBLIC_API_METRIC_TYPES;
    const timestamp = new Date(now).toISOString();
    const metrics: PublicMerchantMetric[] = types.map((type) => {
      const value = metricValueFromAggregate(type, currentAgg);
      const previousValue = metricValueFromAggregate(type, previousAgg);
      const { trend, percentChange } = computeTrend(value, previousValue);
      const replayToken = computeDeterministicReplayToken(
        tenantId,
        merchantId,
        type,
        timeRange,
        timestamp,
        `v=${value}|p=${previousValue}|n=${currentAgg.total}`,
      );
      return {
        merchantId,
        metricType: type,
        value,
        previousValue,
        trend,
        percentChange,
        timeRange,
        sampleSize: currentAgg.total,
        timestamp,
        replayToken,
      };
    });

    const batchReplayToken = computeDeterministicReplayToken(
      tenantId,
      merchantId,
      metricType ?? 'all',
      timeRange,
      timestamp,
      `batch:${metrics.map((m) => m.replayToken).join(',')}`,
    );

    for (const metric of metrics) {
      this.storeReplaySnapshot({
        replayToken: metric.replayToken,
        tenantId,
        merchantId,
        metricType: metric.metricType,
        timeRange,
        timestamp: metric.timestamp,
        metrics: [metric],
      });
    }

    this.storeReplaySnapshot({
      replayToken: batchReplayToken,
      tenantId,
      merchantId,
      metricType: metricType ?? 'all',
      timeRange,
      timestamp,
      metrics,
    });

    return {
      metrics,
      totals: currentAgg,
      cachedAt: now,
      batchReplayToken,
    };
  }

  queryPublicMetrics(auth: PublicApiAuthContext, query: PublicMetricsQuery): PublicMetricsPage {
    const startedAt = this.clock.now();
    try {
      const merchantId = validatePublicMerchantId(query.merchantId);
      this.assertAuthorized(auth, 'metrics:read', merchantId);

      const metricType = validatePublicMetricType(query.metricType);
      const timeRange = validatePublicTimeRange(query.timeRange);
      const limit = validateLimit(query.limit);
      const offset = decodeMetricCursor(query.cursor);

      const now = this.clock.now();
      const cacheKey = `${auth.tenantId}:${merchantId}:${metricType ?? 'all'}:${timeRange}`;
      const existing = this.cache.get(cacheKey);
      const isFresh =
        !query.bypassCache && existing !== undefined && now - existing.cachedAt <= this.cacheTtlMs;

      let entry: CacheEntry;
      let cached = false;

      if (isFresh && existing) {
        entry = existing;
        cached = true;
        this.counters.cacheHitsTotal += 1;
      } else {
        entry = this.computeSnapshot(auth.tenantId, merchantId, metricType, timeRange, now);
        this.cache.set(cacheKey, entry);
        this.counters.cacheMissesTotal += 1;
      }

      const slice = entry.metrics.slice(offset, offset + limit);
      const nextOffset = offset + slice.length;
      const nextCursor = nextOffset < entry.metrics.length ? encodeMetricCursor(nextOffset) : null;

      this.counters.queriesTotal += 1;
      this.emitLog('info', cached ? 'merchant_dashboard_metric.cache_hit' : 'merchant_dashboard_metric.queried', {
        tenantId: auth.tenantId,
        merchantId,
        metricType: metricType ?? 'all',
        timeRange,
        count: slice.length,
        cached,
      });
      this.emitMetric('merchant_dashboard_metric.queries', 1, {
        tenantId: auth.tenantId,
        merchantId,
        timeRange,
        cached: String(cached),
      });
      this.emitTrace('merchant_dashboard_metric.queryPublicMetrics', startedAt, 'ok', {
        tenantId: auth.tenantId,
        merchantId,
        timeRange,
        cached,
        count: slice.length,
      });

      return {
        version: PUBLIC_API_VERSION,
        data: slice,
        meta: {
          merchantId,
          tenantId: auth.tenantId,
          timeRange,
          metricType: metricType ?? null,
          cached,
          cachedAt: new Date(entry.cachedAt).toISOString(),
          replayToken: entry.batchReplayToken,
          count: slice.length,
          nextCursor,
        },
      };
    } catch (error) {
      if (error instanceof MerchantDashboardMetricApiError && error.code === 'INVALID_INPUT') {
        this.counters.validationErrorsTotal += 1;
      }
      this.emitTrace('merchant_dashboard_metric.queryPublicMetrics', startedAt, 'error', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      throw error;
    }
  }

  getPublicSummary(
    auth: PublicApiAuthContext,
    merchantIdInput: string,
    timeRangeInput?: PublicApiTimeRange,
  ): PublicMerchantSummary {
    const merchantId = validatePublicMerchantId(merchantIdInput);
    this.assertAuthorized(auth, 'metrics:read', merchantId);
    const timeRange = validatePublicTimeRange(timeRangeInput);
    const now = this.clock.now();

    const cacheKey = `${auth.tenantId}:${merchantId}:all:${timeRange}`;
    const existing = this.cache.get(cacheKey);
    const entry =
      existing && now - existing.cachedAt <= this.cacheTtlMs
        ? existing
        : this.computeSnapshot(auth.tenantId, merchantId, undefined, timeRange, now);
    this.cache.set(cacheKey, entry);

    return {
      version: PUBLIC_API_VERSION,
      merchantId,
      tenantId: auth.tenantId,
      timeRange,
      totals: {
        totalTransactions: entry.totals.total,
        succeededTransactions: entry.totals.succeeded,
        failedTransactions: entry.totals.failed,
        refundedTransactions: entry.totals.refunded,
        grossVolumeUsd: entry.totals.grossVolumeUsd,
        successRate: entry.totals.successRate,
        averageValueUsd: entry.totals.averageValueUsd,
        refundRate: entry.totals.refundRate,
      },
      metrics: entry.metrics,
      replayToken: entry.batchReplayToken,
      generatedAt: new Date(entry.cachedAt).toISOString(),
    };
  }

  resolveReplaySnapshot(auth: PublicApiAuthContext, replayToken: string): ReplaySnapshotRecord {
    const startedAt = this.clock.now();
    try {
      this.assertAuthorized(auth, 'metrics:replay');

      if (typeof replayToken !== 'string' || !REPLAY_TOKEN_PATTERN.test(replayToken)) {
        throw new MerchantDashboardMetricApiError(
          400,
          'INVALID_INPUT',
          'replayToken must be a valid URL-safe token',
        );
      }

      const record = this.replayStore.get(replayToken);
      if (!record) {
        throw new MerchantDashboardMetricApiError(
          404,
          'REPLAY_TOKEN_NOT_FOUND',
          'Replay token not found or expired',
        );
      }

      if (
        record.tenantId !== auth.tenantId ||
        (!auth.allowedMerchantIds.includes('*') &&
          !auth.allowedMerchantIds.includes(record.merchantId))
      ) {
        this.counters.authDenialsTotal += 1;
        throw new MerchantDashboardMetricApiError(
          403,
          'MERCHANT_ACCESS_DENIED',
          'API key is not authorized to replay this merchant metric snapshot',
        );
      }

      this.counters.replayLookupsTotal += 1;
      this.emitLog('info', 'merchant_dashboard_metric.replayed', {
        tenantId: auth.tenantId,
        merchantId: record.merchantId,
        replayToken,
      });
      this.emitTrace('merchant_dashboard_metric.resolveReplaySnapshot', startedAt, 'ok', {
        tenantId: auth.tenantId,
        merchantId: record.merchantId,
      });

      return record;
    } catch (error) {
      if (error instanceof MerchantDashboardMetricApiError && error.code === 'INVALID_INPUT') {
        this.counters.validationErrorsTotal += 1;
      }
      this.emitTrace('merchant_dashboard_metric.resolveReplaySnapshot', startedAt, 'error', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      throw error;
    }
  }

  getObservabilitySnapshot(): ObservabilityCounters {
    return { ...this.counters };
  }
}

export function createPublicMerchantDashboardMetricService(
  options?: PublicMerchantDashboardMetricServiceOptions,
): PublicMerchantDashboardMetricService {
  return new PublicMerchantDashboardMetricService(options);
}
