import { describe, expect, it, vi } from 'vitest';

vi.mock('./admin/guard', () => ({
  jsonResponse: (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  requireOperator: async () => ({ ok: true as const, operatorId: 'op_test' }),
}));

import {
  createPublicMerchantDashboardMetricService,
  PUBLIC_API_VERSION,
  type PublicApiAuthContext,
} from '../../backend/src/services/merchant_dashboard_metric/index';
import {
  createPublicMerchantMetricsPortalClient,
  handleGetMerchantMetrics,
  handlePublicApiGetMerchantMetrics,
  handlePublicApiIngestMerchantEvent,
  handlePublicApiReplayMerchantMetric,
  handleReplayMerchantMetric,
  type MerchantMetricsDeps,
  type PublicApiMerchantMetricsDeps,
} from './merchant_dashboard_metric';

const FIXED_NOW = Date.parse('2026-12-23T12:00:00.000Z');

function createTestDeps(): {
  deps: PublicApiMerchantMetricsDeps;
  keys: Map<string, PublicApiAuthContext>;
} {
  const service = createPublicMerchantDashboardMetricService({
    clock: { now: () => FIXED_NOW },
  });
  const keys = new Map<string, PublicApiAuthContext>([
    [
      'sk_live_alpha',
      {
        apiKeyId: 'key_alpha',
        tenantId: 'tenant_alpha',
        scopes: ['metrics:read', 'metrics:write', 'metrics:replay'],
        allowedMerchantIds: ['merch_001'],
      },
    ],
    [
      'sk_live_readonly',
      {
        apiKeyId: 'key_ro',
        tenantId: 'tenant_alpha',
        scopes: ['metrics:read'],
        allowedMerchantIds: ['merch_001'],
      },
    ],
  ]);

  return {
    deps: {
      service,
      resolveApiKey: (apiKey) => keys.get(apiKey) ?? null,
    },
    keys,
  };
}

describe('Developer Portal Public API Merchant Dashboard Metric Handlers (#1709)', () => {
  it('ingests events, serves paginated public metrics with replay headers, and resolves replay tokens', async () => {
    const { deps } = createTestDeps();

    // 1. Ingest a transaction event via x-api-key
    const ingestReq = new Request('https://api.agenticpay.dev/api/v1/merchants/merch_001/metrics/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'sk_live_alpha',
      },
      body: JSON.stringify({
        eventId: 'evt_pub_1',
        amountUsd: 250,
        currency: 'USD',
        status: 'succeeded',
        occurredAt: '2026-12-23T11:15:00.000Z',
      }),
    });

    const ingestRes = await handlePublicApiIngestMerchantEvent(
      ingestReq,
      { merchantId: 'merch_001' },
      deps,
    );
    expect(ingestRes.status).toBe(201);
    expect(ingestRes.headers.get('x-api-version')).toBe(PUBLIC_API_VERSION);
    const ingestBody = (await ingestRes.json()) as { data: { recorded: boolean; replayed: boolean } };
    expect(ingestBody.data.recorded).toBe(true);

    // 2. Query public metrics via Authorization: Bearer
    const getReq = new Request(
      'https://api.agenticpay.dev/api/v1/merchants/merch_001/metrics?range=day&limit=3',
      {
        method: 'GET',
        headers: {
          authorization: 'Bearer sk_live_alpha',
        },
      },
    );
    const getRes = await handlePublicApiGetMerchantMetrics(getReq, { merchantId: 'merch_001' }, deps);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('x-cache')).toBe('MISS');
    const replayToken = getRes.headers.get('x-replay-token');
    expect(replayToken).toBeTruthy();

    const getBody = (await getRes.json()) as {
      version: string;
      data: Array<{ metricType: string; value: number }>;
      meta: { count: number; nextCursor: string | null; replayToken: string };
    };
    expect(getBody.version).toBe(PUBLIC_API_VERSION);
    expect(getBody.data).toHaveLength(3);
    expect(getBody.meta.nextCursor).toBeTruthy();

    // 3. Replay snapshot resolution
    const replayReq = new Request(
      `https://api.agenticpay.dev/api/v1/merchants/metrics/replay?token=${encodeURIComponent(replayToken!)}`,
      {
        method: 'GET',
        headers: { 'x-api-key': 'sk_live_alpha' },
      },
    );
    const replayRes = await handlePublicApiReplayMerchantMetric(replayReq, deps);
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as {
      data: { merchantId: string; metrics: Array<{ metricType: string; value: number }> };
    };
    expect(replayBody.data.merchantId).toBe('merch_001');
    const gross = replayBody.data.metrics.find((m) => m.metricType === 'gross_volume_usd');
    expect(gross?.value).toBe(250);
  });

  it('rejects unauthenticated requests, insufficient scopes, and malformed JSON bodies', async () => {
    const { deps } = createTestDeps();

    // Missing API key -> 401
    const noAuthReq = new Request('https://api.agenticpay.dev/api/v1/merchants/merch_001/metrics');
    const noAuthRes = await handlePublicApiGetMerchantMetrics(
      noAuthReq,
      { merchantId: 'merch_001' },
      deps,
    );
    expect(noAuthRes.status).toBe(401);

    // Read-only key attempting write -> 403
    const forbiddenReq = new Request(
      'https://api.agenticpay.dev/api/v1/merchants/merch_001/metrics/events',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'sk_live_readonly',
        },
        body: JSON.stringify({
          eventId: 'evt_denied',
          amountUsd: 10,
          status: 'succeeded',
          occurredAt: '2026-12-23T11:00:00.000Z',
        }),
      },
    );
    const forbiddenRes = await handlePublicApiIngestMerchantEvent(
      forbiddenReq,
      { merchantId: 'merch_001' },
      deps,
    );
    expect(forbiddenRes.status).toBe(403);

    // Invalid JSON -> 400
    const badJsonReq = new Request(
      'https://api.agenticpay.dev/api/v1/merchants/merch_001/metrics/events',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': 'sk_live_alpha',
        },
        body: '{invalid-json',
      },
    );
    const badJsonRes = await handlePublicApiIngestMerchantEvent(
      badJsonReq,
      { merchantId: 'merch_001' },
      deps,
    );
    expect(badJsonRes.status).toBe(400);
  });

  it('provides a typed Developer Portal client wrapper', () => {
    const { deps, keys } = createTestDeps();
    const client = createPublicMerchantMetricsPortalClient(deps.service, keys.get('sk_live_alpha')!);

    client.recordEvent({
      eventId: 'evt_client_1',
      merchantId: 'merch_001',
      amountUsd: 80,
      status: 'succeeded',
      occurredAt: '2026-12-23T11:45:00.000Z',
    });

    const summary = client.getSummary('merch_001', 'hour');
    expect(summary.totals.totalTransactions).toBe(1);
    expect(summary.totals.grossVolumeUsd).toBe(80);
    expect(client.replay(summary.replayToken).merchantId).toBe('merch_001');
  });

  it('keeps legacy operator endpoints deterministic and wired to PublicMerchantDashboardMetricService', async () => {
    const service = createPublicMerchantDashboardMetricService({
      clock: { now: () => FIXED_NOW },
    });
    service.recordTransactionEvent(
      {
        apiKeyId: 'op_seed',
        tenantId: 'operator-default',
        scopes: ['metrics:write'],
        allowedMerchantIds: ['*'],
      },
      {
        eventId: 'evt_op_1',
        merchantId: 'merch_op',
        amountUsd: 120,
        status: 'succeeded',
        occurredAt: '2026-12-23T11:30:00.000Z',
      },
    );

    const operatorDeps = {
      clock: { now: () => FIXED_NOW },
      metrics: { cache: new Map(), replayLog: new Map() },
      publicMetricService: service,
    } as unknown as MerchantMetricsDeps;

    const req = new Request('https://portal.agenticpay.dev/api/merchant/merch_op/metrics?range=day');
    const res = await handleGetMerchantMetrics(req, { merchantId: 'merch_op' }, operatorDeps);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{ metricType: string; value: number; replayToken: string }>;
    };
    const avg = body.data.find((m) => m.metricType === 'average_value');
    expect(avg?.value).toBe(120);

    const replayReq = new Request(
      `https://portal.agenticpay.dev/api/merchant/metrics/replay?token=${encodeURIComponent(avg!.replayToken)}`,
    );
    const replayRes = await handleReplayMerchantMetric(replayReq, operatorDeps);
    expect(replayRes.status).toBe(200);
  });
});
