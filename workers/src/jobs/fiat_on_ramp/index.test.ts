import { describe, expect, it, vi } from 'vitest';
import {
  HighVolumeFiatOnRampWorker,
  splitOrderIntoChunks,
  type FiatOnRampProvider,
  type FiatOnRampTelemetry,
  type HighVolumeTenantPolicy,
} from './index';

const HV_POLICY: HighVolumeTenantPolicy = {
  tenantId: 'hv-merchant-1',
  tier: 'high_volume',
  enabled: true,
  maxSingleOrderMinor: 50_000_000,
  dailyVolumeCapMinor: 80_000_000,
  maxChunkSizeMinor: 10_000_000,
  allowedCorridors: ['USD-USDC', 'EUR-USDC'],
  maxConcurrentChunks: 2,
};

describe('HighVolumeFiatOnRampWorker (#1720)', () => {
  it('chunks large high-volume orders, tracks daily quota, and replays idempotently', async () => {
    const telemetry: FiatOnRampTelemetry[] = [];
    const primary: FiatOnRampProvider = {
      name: 'ramp-primary',
      executeChunk: vi.fn(async ({ chunkId }) => ({ txReference: `tx-${chunkId}` })),
    };

    const worker = new HighVolumeFiatOnRampWorker({
      providers: [primary],
      policies: [HV_POLICY],
      clock: () => 1_700_000_000_000,
      onTelemetry: (e) => telemetry.push(e),
    });

    expect(splitOrderIntoChunks(25_000_000, 10_000_000)).toEqual([10_000_000, 10_000_000, 5_000_000]);

    const first = await worker.processOrder({
      orderId: 'ord-1',
      idempotencyKey: 'idem-1',
      tenantId: 'hv-merchant-1',
      fiatCurrency: 'USD',
      assetCode: 'USDC',
      amountMinor: 25_000_000,
      destinationAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      requestedAtMs: 1_700_000_000_000,
    });

    expect(first.status).toBe('settled');
    expect(first.chunks).toHaveLength(3);
    expect(first.settledMinor).toBe(25_000_000);
    expect(worker.getDailyUsedMinor('hv-merchant-1')).toBe(25_000_000);

    const replay = await worker.processOrder({
      orderId: 'ord-1',
      idempotencyKey: 'idem-1',
      tenantId: 'hv-merchant-1',
      fiatCurrency: 'USD',
      assetCode: 'USDC',
      amountMinor: 25_000_000,
      destinationAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      requestedAtMs: 1_700_000_000_000,
    });
    expect(replay.replayed).toBe(true);
    expect(primary.executeChunk).toHaveBeenCalledTimes(3);
    expect(telemetry.some((e) => e.type === 'fiat_on_ramp.order.replayed')).toBe(true);
  });

  it('fails over to secondary provider when primary rejects a chunk and enforces caps', async () => {
    const telemetry: FiatOnRampTelemetry[] = [];
    const primary: FiatOnRampProvider = {
      name: 'ramp-primary',
      executeChunk: vi.fn().mockRejectedValueOnce(new Error('liquidity pool exhausted')).mockResolvedValue({ txReference: 'tx-p' }),
    };
    const secondary: FiatOnRampProvider = {
      name: 'ramp-backup',
      executeChunk: vi.fn(async ({ chunkId }) => ({ txReference: `backup-${chunkId}` })),
    };

    const worker = new HighVolumeFiatOnRampWorker({
      providers: [primary, secondary],
      policies: [HV_POLICY],
      clock: () => 1_700_000_000_000,
      onTelemetry: (e) => telemetry.push(e),
    });

    const res = await worker.processOrder({
      orderId: 'ord-2',
      idempotencyKey: 'idem-2',
      tenantId: 'hv-merchant-1',
      fiatCurrency: 'EUR',
      assetCode: 'USDC',
      amountMinor: 15_000_000,
      destinationAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      requestedAtMs: 1_700_000_000_000,
    });
    expect(res.status).toBe('settled');
    expect(res.chunks.some((c) => c.provider === 'ramp-backup')).toBe(true);
    expect(telemetry.some((e) => e.type === 'fiat_on_ramp.provider.failover')).toBe(true);

    const rejected = await worker.processOrder({
      orderId: 'ord-3',
      idempotencyKey: 'idem-3',
      tenantId: 'hv-merchant-1',
      fiatCurrency: 'JPY',
      assetCode: 'USDC',
      amountMinor: 5_000_000,
      destinationAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      requestedAtMs: 1_700_000_000_000,
    });
    expect(rejected.status).toBe('rejected');
    expect(rejected.errors[0]).toContain('Corridor JPY-USDC');
  });
});
