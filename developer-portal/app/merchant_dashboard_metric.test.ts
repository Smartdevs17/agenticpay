import { describe, expect, it } from 'vitest';
import {
  replayMerchantMetricEvents,
  type MerchantMetricEvent,
} from '../../mobile/src/screens/merchant_dashboard_metric';
import { verifyDeterministicMetricReplay } from './merchant_dashboard_metric';

describe('developer portal merchant dashboard metric replay verifier (#1751)', () => {
  const events: MerchantMetricEvent[] = [
    { eventId: 'evt-1', merchantId: 'm-9', sequence: 1, occurredAtMs: 100, type: 'payment_settled', currency: 'USD', amountMinor: '10000' },
    { eventId: 'evt-2', merchantId: 'm-9', sequence: 2, occurredAtMs: 200, type: 'chargeback_opened', currency: 'USD', amountMinor: '2500' },
  ];

  it('verifies parity when replayed event log matches the expected snapshot', () => {
    const baseline = replayMerchantMetricEvents('m-9', events);
    const telemetry: Array<{ matched: boolean; mismatchCount: number }> = [];

    const check = verifyDeterministicMetricReplay('m-9', baseline, [...events].reverse(), {
      onTelemetry: (t) => telemetry.push({ matched: t.matched, mismatchCount: t.mismatchCount }),
    });

    expect(check.matched).toBe(true);
    expect(check.mismatches).toEqual([]);
    expect(telemetry[0]).toEqual({ matched: true, mismatchCount: 0 });
  });

  it('detects drift when expected snapshot differs from replayed event log', () => {
    const baseline = replayMerchantMetricEvents('m-9', events);
    const drifted = {
      ...baseline,
      replayDigest: '00000000',
      byCurrency: [
        { ...baseline.byCurrency[0], netVolumeMinor: '99999' },
      ],
    };

    const check = verifyDeterministicMetricReplay('m-9', drifted, events);
    expect(check.matched).toBe(false);
    expect(check.mismatches.some((m) => m.includes('digest mismatch'))).toBe(true);
    expect(check.mismatches.some((m) => m.includes('USD netVolumeMinor drift'))).toBe(true);
  });
});
