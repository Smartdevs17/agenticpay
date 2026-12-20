import { describe, expect, it } from 'vitest';
import {
  MerchantMetricReplayError,
  replayMerchantMetricEvents,
  type MerchantMetricEvent,
  type MerchantMetricReplayTelemetry,
} from './index';

describe('mobile merchant dashboard metric deterministic replay (#1751)', () => {
  const sampleEvents: MerchantMetricEvent[] = [
    { eventId: 'e1', merchantId: 'm-1', sequence: 1, occurredAtMs: 1000, type: 'payment_settled', currency: 'USD', amountMinor: '50000' },
    { eventId: 'e2', merchantId: 'm-1', sequence: 2, occurredAtMs: 2000, type: 'payment_settled', currency: 'USD', amountMinor: '30000' },
    { eventId: 'e3', merchantId: 'm-1', sequence: 3, occurredAtMs: 3000, type: 'payment_refunded', currency: 'USD', amountMinor: '10000' },
    { eventId: 'e4', merchantId: 'm-1', sequence: 4, occurredAtMs: 4000, type: 'payment_failed', currency: 'USD', amountMinor: '20000' },
    { eventId: 'e5', merchantId: 'm-1', sequence: 5, occurredAtMs: 5000, type: 'payment_settled', currency: 'EUR', amountMinor: '15000' },
  ];

  it('produces bit-identical metrics and replayDigest regardless of event order or duplicates', () => {
    const telemetry: MerchantMetricReplayTelemetry[] = [];
    const ordered = replayMerchantMetricEvents('m-1', sampleEvents, {
      onTelemetry: (t) => telemetry.push(t),
    });
    const shuffledWithDups = replayMerchantMetricEvents('m-1', [
      sampleEvents[4],
      sampleEvents[2],
      sampleEvents[0],
      sampleEvents[2], // duplicate
      sampleEvents[3],
      sampleEvents[1],
      sampleEvents[0], // duplicate
    ]);

    expect(ordered.eventsApplied).toBe(5);
    expect(ordered.duplicatesSkipped).toBe(0);
    expect(shuffledWithDups.eventsApplied).toBe(5);
    expect(shuffledWithDups.duplicatesSkipped).toBe(2);
    expect(ordered.replayDigest).toBe(shuffledWithDups.replayDigest);
    expect(ordered.byCurrency).toEqual(shuffledWithDups.byCurrency);

    const usd = ordered.byCurrency.find((c) => c.currency === 'USD')!;
    expect(usd).toMatchObject({
      settledCount: 2,
      failedCount: 1,
      refundedCount: 1,
      grossVolumeMinor: '80000',
      refundedVolumeMinor: '10000',
      netVolumeMinor: '70000',
      successRateBps: 6666,
    });
    expect(telemetry[0]).toMatchObject({
      event: 'merchant_dashboard_metric.replayed',
      replayDigest: ordered.replayDigest,
    });
  });

  it('fails closed on cross-merchant events and invalid amounts', () => {
    expect(() =>
      replayMerchantMetricEvents('m-1', [
        { ...sampleEvents[0], merchantId: 'm-other' },
      ]),
    ).toThrow(MerchantMetricReplayError);

    expect(() =>
      replayMerchantMetricEvents('m-1', [
        { ...sampleEvents[0], amountMinor: '-10' },
      ]),
    ).toThrow(/amountMinor/);
  });
});
