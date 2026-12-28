import { describe, expect, it } from 'vitest';
import {
  FiatOnRampJob,
  computeAssetAmountUnits,
  computeFeeMinor,
  createDefaultTenantProfile,
  createFiatOnRampWorkerHandler,
  type FiatOnRampOrderInput,
  type FiatOnRampProviderAdapter,
  type FiatOnRampTelemetryEvent,
} from './index';

const DEST = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';

function makeProvider(
  overrides: Partial<FiatOnRampProviderAdapter> & {
    id: string;
    failTimes?: number;
    fxRateMicros?: number;
  },
): FiatOnRampProviderAdapter {
  let remainingFailures = overrides.failTimes ?? 0;
  const fxRateMicros = overrides.fxRateMicros ?? 1_000_000;
  const feeBps = overrides.feeBps ?? 30;
  let seq = 0;

  return {
    id: overrides.id,
    priority: overrides.priority ?? 1,
    supportedCurrencies: overrides.supportedCurrencies ?? ['USD', 'EUR'],
    supportedRails: overrides.supportedRails ?? ['fednow', 'sepa_instant', 'ach_same_day', 'wire'],
    feeBps,
    quote:
      overrides.quote ??
      (async () => ({
        providerId: overrides.id,
        fxRateMicros,
        providerFeeBps: feeBps,
        estimatedSettlementSeconds: 15,
      })),
    execute:
      overrides.execute ??
      (async (_input, quote) => {
        if (remainingFailures > 0) {
          remainingFailures -= 1;
          throw new Error(`${overrides.id} upstream timeout`);
        }
        seq += 1;
        return {
          providerReference: `${overrides.id}-ref-${seq}`,
          fxRateMicros: quote.fxRateMicros,
          settled: true,
        };
      }),
  };
}

function makeOrder(overrides: Partial<FiatOnRampOrderInput> = {}): FiatOnRampOrderInput {
  return {
    idempotencyKey: 'idem-1',
    tenantId: 'tenant-hv',
    orderId: 'ord-1',
    fiatCurrency: 'USD',
    fiatAmountMinor: 10_000_000, // $100,000.00
    assetCode: 'USDC',
    assetDecimals: 6,
    rail: 'fednow',
    destinationAddress: DEST,
    correlationId: 'trace-1',
    ...overrides,
  };
}

describe('FiatOnRampJob', () => {
  it('computes exact minor-unit fees and BigInt crypto asset units without float drift', () => {
    expect(computeFeeMinor(10_000_000, 25)).toBe(25_000); // 0.25% of $100,000 = $250.00
    expect(computeFeeMinor(1_000, 25)).toBe(3); // 2.5 -> 3 (half-up)
    expect(computeFeeMinor(0, 25)).toBe(0);

    // $99,750.00 net * 1.000000 FX at 6 decimals = 99,750,000,000 USDC base units
    expect(computeAssetAmountUnits(9_975_000, 1_000_000, 6)).toBe('99750000000');
    // EUR 100.00 net * 1.085000 USD/EUR at 6 decimals = 108,500,000 USDC base units
    expect(computeAssetAmountUnits(10_000, 1_085_000, 6)).toBe('108500000');
    // 7 decimals (XLM)
    expect(computeAssetAmountUnits(10_000, 1_000_000, 7)).toBe('1000000000');
  });

  it('settles high-volume tenant orders, links receipts, and deduplicates retries', async () => {
    let tick = 1_750_000_000_000;
    const events: FiatOnRampTelemetryEvent[] = [];
    const job = new FiatOnRampJob({
      providers: [makeProvider({ id: 'circle-fednow', priority: 1, feeBps: 30 })],
      now: () => (tick += 1_000),
      onEvent: (e) => events.push(e),
    });

    job.registerTenantProfile(createDefaultTenantProfile('tenant-hv', 'high_volume', true));

    const first = await job.submitOrder(makeOrder());
    expect(first.ok).toBe(true);
    expect(first.status).toBe(201);
    expect(first.deduplicated).toBe(false);
    // high_volume tier feeBps (25) < provider feeBps (30) -> 25 bps applied
    expect(first.settlement?.feeMinor).toBe(25_000);
    expect(first.settlement?.netFiatMinor).toBe(9_975_000);
    expect(first.settlement?.assetAmountUnits).toBe('99750000000');
    expect(first.receipt?.digest).toMatch(/^[0-9a-f]{64}$/);

    // Retry with same idempotencyKey returns deduplicated result without double-counting volume
    const retry = await job.submitOrder(makeOrder());
    expect(retry.ok).toBe(true);
    expect(retry.deduplicated).toBe(true);
    expect(retry.receipt?.digest).toBe(first.receipt?.digest);

    // Second distinct order links to first receipt
    const second = await job.submitOrder(
      makeOrder({ idempotencyKey: 'idem-2', orderId: 'ord-2', fiatAmountMinor: 5_000_000 }),
    );
    expect(second.ok).toBe(true);
    expect(second.receipt?.prevDigest).toBe(first.receipt?.digest);

    const verification = await job.verifyTenantReceipts('tenant-hv');
    expect(verification.valid).toBe(true);
    expect(verification.checkedCount).toBe(2);

    const metrics = job.getMetrics();
    expect(metrics.settledCount).toBe(2);
    expect(metrics.deduplicatedCount).toBe(1);
    expect(metrics.totalFiatVolumeMinor).toBe(15_000_000);
    expect(events.map((e) => e.event)).toEqual([
      'fiat_on_ramp.settled',
      'fiat_on_ramp.deduplicated',
      'fiat_on_ramp.settled',
    ]);
  });

  it('fails over to backup provider and opens/recovers circuit breaker', async () => {
    let clock = 1_750_000_000_000;
    const events: FiatOnRampTelemetryEvent[] = [];
    const primary = makeProvider({ id: 'primary-rail', priority: 1, feeBps: 20, failTimes: 2 });
    const backup = makeProvider({ id: 'backup-rail', priority: 2, feeBps: 35, failTimes: 0 });

    const job = new FiatOnRampJob({
      providers: [backup, primary],
      now: () => clock,
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownMs: 30_000,
      onEvent: (e) => events.push(e),
    });
    job.registerTenantProfile(createDefaultTenantProfile('tenant-hv', 'high_volume', true));

    // Order 1: primary fails (1/2) -> fails over to backup
    const r1 = await job.submitOrder(makeOrder({ idempotencyKey: 'k1', orderId: 'o1' }));
    expect(r1.ok).toBe(true);
    expect(r1.settlement?.provider).toBe('backup-rail');
    expect(r1.settlement?.attempts).toBe(2);

    // Order 2: primary fails (2/2) -> circuit opens -> fails over to backup
    const r2 = await job.submitOrder(makeOrder({ idempotencyKey: 'k2', orderId: 'o2' }));
    expect(r2.ok).toBe(true);
    expect(r2.settlement?.provider).toBe('backup-rail');

    const midMetrics = job.getMetrics();
    expect(midMetrics.failoverCount).toBe(2);
    expect(midMetrics.circuitBreakerTrips).toBe(1);
    expect(midMetrics.providers.find((p) => p.providerId === 'primary-rail')?.circuitOpen).toBe(true);

    // Order 3 during cooldown skips primary immediately (1 attempt)
    const r3 = await job.submitOrder(makeOrder({ idempotencyKey: 'k3', orderId: 'o3' }));
    expect(r3.ok).toBe(true);
    expect(r3.settlement?.provider).toBe('backup-rail');
    expect(r3.settlement?.attempts).toBe(1);

    // Advance past cooldown -> primary recovers and serves order 4
    clock += 31_000;
    const r4 = await job.submitOrder(makeOrder({ idempotencyKey: 'k4', orderId: 'o4' }));
    expect(r4.ok).toBe(true);
    expect(r4.settlement?.provider).toBe('primary-rail');
    expect(events.some((e) => e.event === 'fiat_on_ramp.circuit_opened')).toBe(true);
  });

  it('enforces KYC, rail allowlist, per-order caps, daily volume cap, and per-minute rate limit', async () => {
    let clock = 1_750_000_000_000;
    const job = new FiatOnRampJob({
      providers: [makeProvider({ id: 'p1', supportedRails: ['fednow', 'wire', 'card'] })],
      now: () => clock,
    });

    // Unverified KYC tenant rejected
    job.registerTenantProfile(createDefaultTenantProfile('tenant-unverified', 'high_volume', false));
    const noKyc = await job.submitOrder(makeOrder({ tenantId: 'tenant-unverified' }));
    expect(noKyc.ok).toBe(false);
    expect(noKyc.code).toBe('KYC_REQUIRED');

    // Standard tenant attempting fednow (disallowed)
    const badRail = await job.submitOrder(
      makeOrder({ tenantId: 'tenant-std', rail: 'fednow', fiatAmountMinor: 10_000 }),
    );
    expect(badRail.ok).toBe(false);
    expect(badRail.code).toBe('RAIL_NOT_ALLOWED');

    // Tight custom limits for rate & daily cap testing
    job.registerTenantProfile({
      tenantId: 'tenant-tight',
      tier: 'high_volume',
      minOrderMinor: 10_000,
      maxOrderMinor: 100_000,
      dailyVolumeLimitMinor: 150_000,
      maxOrdersPerMinute: 2,
      feeBps: 25,
      allowedRails: ['fednow'],
      kycVerified: true,
    });

    const tooSmall = await job.submitOrder(
      makeOrder({ tenantId: 'tenant-tight', idempotencyKey: 's1', fiatAmountMinor: 5_000 }),
    );
    expect(tooSmall.code).toBe('BELOW_MIN_ORDER');

    const tooBig = await job.submitOrder(
      makeOrder({ tenantId: 'tenant-tight', idempotencyKey: 'b1', fiatAmountMinor: 200_000 }),
    );
    expect(tooBig.code).toBe('EXCEEDS_MAX_ORDER');

    // 1st order: 80_000 succeeds
    const ok1 = await job.submitOrder(
      makeOrder({ tenantId: 'tenant-tight', idempotencyKey: 'ok1', orderId: 'o1', fiatAmountMinor: 80_000 }),
    );
    expect(ok1.ok).toBe(true);

    // 2nd order: 80_000 exceeds 150_000 daily cap
    const capHit = await job.submitOrder(
      makeOrder({ tenantId: 'tenant-tight', idempotencyKey: 'cap1', orderId: 'o2', fiatAmountMinor: 80_000 }),
    );
    expect(capHit.code).toBe('DAILY_VOLUME_LIMIT_EXCEEDED');

    // 2nd valid order: 50_000 succeeds (total 130_000, 2 orders in minute)
    const ok2 = await job.submitOrder(
      makeOrder({ tenantId: 'tenant-tight', idempotencyKey: 'ok2', orderId: 'o3', fiatAmountMinor: 50_000 }),
    );
    expect(ok2.ok).toBe(true);

    // 3rd order within same minute hits per-minute burst limit
    const burstHit = await job.submitOrder(
      makeOrder({ tenantId: 'tenant-tight', idempotencyKey: 'ok3', orderId: 'o4', fiatAmountMinor: 10_000 }),
    );
    expect(burstHit.code).toBe('RATE_LIMIT_EXCEEDED');

    // After 61 seconds, burst window clears and 10_000 order succeeds (total 140_000 <= 150_000)
    clock += 61_000;
    const ok3 = await job.submitOrder(
      makeOrder({ tenantId: 'tenant-tight', idempotencyKey: 'ok3', orderId: 'o4', fiatAmountMinor: 10_000 }),
    );
    expect(ok3.ok).toBe(true);
  });

  it('processes high-volume batches with partial-failure isolation and exposes Worker HTTP routes', async () => {
    const job = new FiatOnRampJob({
      providers: [makeProvider({ id: 'circle-wire' })],
    });
    job.registerTenantProfile(createDefaultTenantProfile('tenant-hv', 'high_volume', true));
    const handler = createFiatOnRampWorkerHandler(job);

    // Batch with 2 valid orders and 1 invalid currency -> 207 Multi-Status
    const batchRes = await handler(
      new Request('https://worker.agenticpay.test/api/v1/fiat-on-ramp/orders/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Trace-Id': 'trace-batch-1' },
        body: JSON.stringify({
          orders: [
            makeOrder({ idempotencyKey: 'b-1', orderId: 'bo-1', fiatAmountMinor: 50_000 }),
            makeOrder({ idempotencyKey: 'b-2', orderId: 'bo-2', fiatCurrency: 'bad' }),
            makeOrder({ idempotencyKey: 'b-3', orderId: 'bo-3', fiatAmountMinor: 75_000 }),
          ],
        }),
      }),
    );
    expect(batchRes.status).toBe(207);
    expect(batchRes.headers.get('X-Trace-Id')).toBe('trace-batch-1');
    const batchBody = (await batchRes.json()) as {
      succeeded: number;
      failed: number;
      totalFiatMinor: number;
    };
    expect(batchBody.succeeded).toBe(2);
    expect(batchBody.failed).toBe(1);
    expect(batchBody.totalFiatMinor).toBe(125_000);

    // GET receipts verifies the 2-entry receipt chain
    const rcptRes = await handler(
      new Request('https://worker.agenticpay.test/api/v1/fiat-on-ramp/receipts?tenantId=tenant-hv'),
    );
    expect(rcptRes.status).toBe(200);
    const rcptBody = (await rcptRes.json()) as {
      receipts: unknown[];
      verification: { valid: boolean; checkedCount: number };
    };
    expect(rcptBody.receipts).toHaveLength(2);
    expect(rcptBody.verification.valid).toBe(true);
    expect(rcptBody.verification.checkedCount).toBe(2);

    // GET metrics reports live counters
    const metricsRes = await handler(
      new Request('https://worker.agenticpay.test/api/v1/fiat-on-ramp/metrics'),
    );
    expect(metricsRes.status).toBe(200);
    const metricsBody = (await metricsRes.json()) as {
      metrics: { settledCount: number; rejectedCount: number };
    };
    expect(metricsBody.metrics.settledCount).toBe(2);
    expect(metricsBody.metrics.rejectedCount).toBe(1);
  });
});
