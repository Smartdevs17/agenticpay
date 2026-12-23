import { describe, expect, it } from 'vitest';
import {
  createPublicMerchantDashboardMetricService,
  MerchantDashboardMetricApiError,
  PUBLIC_API_METRIC_TYPES,
  PUBLIC_API_VERSION,
  type MetricLogEvent,
  type MetricObservation,
  type PublicApiAuthContext,
  type TraceSpanRecord,
} from './index';

const BASE_NOW = Date.parse('2026-12-23T12:00:00.000Z');

function createAuth(overrides: Partial<PublicApiAuthContext> = {}): PublicApiAuthContext {
  return {
    apiKeyId: 'key_live_1',
    tenantId: 'tenant_alpha',
    scopes: ['metrics:read', 'metrics:write', 'metrics:replay'],
    allowedMerchantIds: ['merchant_1'],
    ...overrides,
  };
}

describe('PublicMerchantDashboardMetricService (#1709)', () => {
  it('ingests events idempotently, rejects payload conflicts, and aggregates all public metrics accurately', () => {
    let now = BASE_NOW;
    const logs: MetricLogEvent[] = [];
    const metricObs: MetricObservation[] = [];
    const traces: TraceSpanRecord[] = [];

    const service = createPublicMerchantDashboardMetricService({
      clock: { now: () => now },
      observability: {
        onLog: (entry) => logs.push(entry),
        onMetric: (obs) => metricObs.push(obs),
        onTrace: (span) => traces.push(span),
      },
    });
    const auth = createAuth();

    // Previous day window (for trend computation): 1 succeeded ($100)
    const prev = service.recordTransactionEvent(auth, {
      eventId: 'evt_prev_1',
      merchantId: 'merchant_1',
      amountUsd: 100,
      currency: 'usd',
      status: 'succeeded',
      occurredAt: '2026-12-22T08:00:00.000Z',
    });
    expect(prev).toEqual({
      recorded: true,
      replayed: false,
      eventId: 'evt_prev_1',
      merchantId: 'merchant_1',
    });

    // Current day window: 2 succeeded ($120, $180), 1 failed ($50), 1 refunded ($40)
    service.recordTransactionEvent(auth, {
      eventId: 'evt_1',
      merchantId: 'merchant_1',
      amountUsd: 120,
      status: 'succeeded',
      occurredAt: '2026-12-23T09:00:00.000Z',
    });
    service.recordTransactionEvent(auth, {
      eventId: 'evt_2',
      merchantId: 'merchant_1',
      amountUsd: 180,
      status: 'succeeded',
      occurredAt: '2026-12-23T10:00:00.000Z',
    });
    service.recordTransactionEvent(auth, {
      eventId: 'evt_3',
      merchantId: 'merchant_1',
      amountUsd: 50,
      status: 'failed',
      occurredAt: '2026-12-23T10:30:00.000Z',
    });
    service.recordTransactionEvent(auth, {
      eventId: 'evt_4',
      merchantId: 'merchant_1',
      amountUsd: 40,
      status: 'refunded',
      occurredAt: '2026-12-23T11:00:00.000Z',
    });

    // Identical retry is idempotent
    const replay = service.recordTransactionEvent(auth, {
      eventId: 'evt_1',
      merchantId: 'merchant_1',
      amountUsd: 120,
      status: 'succeeded',
      occurredAt: '2026-12-23T09:00:00.000Z',
    });
    expect(replay.recorded).toBe(false);
    expect(replay.replayed).toBe(true);

    // Conflicting retry throws 409 IDEMPOTENCY_CONFLICT
    expect(() =>
      service.recordTransactionEvent(auth, {
        eventId: 'evt_1',
        merchantId: 'merchant_1',
        amountUsd: 999,
        status: 'succeeded',
        occurredAt: '2026-12-23T09:00:00.000Z',
      }),
    ).toThrowError(MerchantDashboardMetricApiError);

    const summary = service.getPublicSummary(auth, 'merchant_1', 'day');
    expect(summary.version).toBe(PUBLIC_API_VERSION);
    expect(summary.totals).toEqual({
      totalTransactions: 4,
      succeededTransactions: 2,
      failedTransactions: 1,
      refundedTransactions: 1,
      grossVolumeUsd: 300,
      successRate: 0.5,
      averageValueUsd: 150,
      refundRate: 0.25,
    });

    const page = service.queryPublicMetrics(auth, {
      merchantId: 'merchant_1',
      timeRange: 'day',
    });
    expect(page.data).toHaveLength(PUBLIC_API_METRIC_TYPES.length);
    expect(page.meta.cached).toBe(true);

    const volume = page.data.find((m) => m.metricType === 'transaction_volume');
    expect(volume?.value).toBe(4);
    expect(volume?.previousValue).toBe(1);
    expect(volume?.trend).toBe('up');
    expect(volume?.percentChange).toBe(300);

    const gross = page.data.find((m) => m.metricType === 'gross_volume_usd');
    expect(gross?.value).toBe(300);
    expect(gross?.previousValue).toBe(100);
    expect(gross?.trend).toBe('up');

    // Observability hooks fired
    expect(logs.some((l) => l.event === 'merchant_dashboard_metric.ingested')).toBe(true);
    expect(metricObs.some((m) => m.name === 'merchant_dashboard_metric.events_ingested')).toBe(true);
    expect(traces.some((t) => t.operation === 'merchant_dashboard_metric.queryPublicMetrics')).toBe(true);

    const counters = service.getObservabilitySnapshot();
    expect(counters.eventsIngestedTotal).toBe(5);
    expect(counters.eventsReplayedTotal).toBe(1);
    expect(counters.queriesTotal).toBe(1);
    expect(counters.cacheHitsTotal).toBe(1);

    // Advance clock beyond cache TTL -> cache miss
    now += 120_000;
    const freshPage = service.queryPublicMetrics(auth, {
      merchantId: 'merchant_1',
      timeRange: 'day',
    });
    expect(freshPage.meta.cached).toBe(false);
    expect(service.getObservabilitySnapshot().cacheMissesTotal).toBe(1);
  });

  it('supports cursor pagination and deterministic replay token resolution with tenant isolation', () => {
    const service = createPublicMerchantDashboardMetricService({
      clock: { now: () => BASE_NOW },
    });
    const authA = createAuth({ tenantId: 'tenant_a', allowedMerchantIds: ['m_1'] });
    const authB = createAuth({ tenantId: 'tenant_b', allowedMerchantIds: ['*'] });

    service.recordTransactionEvent(authA, {
      eventId: 'e1',
      merchantId: 'm_1',
      amountUsd: 55,
      status: 'succeeded',
      occurredAt: '2026-12-23T11:30:00.000Z',
    });

    const page1 = service.queryPublicMetrics(authA, {
      merchantId: 'm_1',
      timeRange: 'hour',
      limit: 2,
    });
    expect(page1.data).toHaveLength(2);
    expect(page1.meta.nextCursor).not.toBeNull();

    const page2 = service.queryPublicMetrics(authA, {
      merchantId: 'm_1',
      timeRange: 'hour',
      limit: 2,
      cursor: page1.meta.nextCursor ?? undefined,
    });
    expect(page2.data).toHaveLength(2);
    expect(page2.data[0].metricType).not.toBe(page1.data[0].metricType);

    // Replay resolves for owning tenant
    const snapshot = service.resolveReplaySnapshot(authA, page1.meta.replayToken);
    expect(snapshot.merchantId).toBe('m_1');
    expect(snapshot.metrics).toHaveLength(PUBLIC_API_METRIC_TYPES.length);

    // Cross-tenant replay is denied
    expect(() => service.resolveReplaySnapshot(authB, page1.meta.replayToken)).toThrowError(
      /not authorized to replay/i,
    );

    // Unknown replay token returns 404
    try {
      service.resolveReplaySnapshot(authA, 'abcdefghijklmnopqrstuvwx');
      expect.unreachable('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(MerchantDashboardMetricApiError);
      expect((err as MerchantDashboardMetricApiError).statusCode).toBe(404);
      expect((err as MerchantDashboardMetricApiError).code).toBe('REPLAY_TOKEN_NOT_FOUND');
    }
  });

  it('enforces scopes, merchant allow-lists, and strict input validation', () => {
    const service = createPublicMerchantDashboardMetricService({
      clock: { now: () => BASE_NOW },
    });

    const readOnlyAuth = createAuth({ scopes: ['metrics:read'], allowedMerchantIds: ['merchant_1'] });

    // Missing metrics:write scope
    try {
      service.recordTransactionEvent(readOnlyAuth, {
        eventId: 'evt_fail',
        merchantId: 'merchant_1',
        amountUsd: 10,
        status: 'succeeded',
        occurredAt: '2026-12-23T11:00:00.000Z',
      });
      expect.unreachable('should throw');
    } catch (err) {
      expect((err as MerchantDashboardMetricApiError).statusCode).toBe(403);
      expect((err as MerchantDashboardMetricApiError).code).toBe('INSUFFICIENT_SCOPE');
    }

    // Disallowed merchantId
    try {
      service.queryPublicMetrics(readOnlyAuth, { merchantId: 'merchant_other' });
      expect.unreachable('should throw');
    } catch (err) {
      expect((err as MerchantDashboardMetricApiError).statusCode).toBe(403);
      expect((err as MerchantDashboardMetricApiError).code).toBe('MERCHANT_ACCESS_DENIED');
    }

    // Invalid merchantId & malformed cursor
    const fullAuth = createAuth({ allowedMerchantIds: ['*'] });
    expect(() => service.queryPublicMetrics(fullAuth, { merchantId: '../etc/passwd' })).toThrowError(
      MerchantDashboardMetricApiError,
    );
    expect(() =>
      service.queryPublicMetrics(fullAuth, { merchantId: 'merchant_1', cursor: 'not-valid-json' }),
    ).toThrowError(MerchantDashboardMetricApiError);
    expect(service.getObservabilitySnapshot().validationErrorsTotal).toBe(2);
    expect(service.getObservabilitySnapshot().authDenialsTotal).toBe(2);
  });
});
