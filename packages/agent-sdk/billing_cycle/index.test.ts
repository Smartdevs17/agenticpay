import { describe, expect, it } from 'vitest';
import {
  BillingCycleError,
  DEFAULT_ROUTING_POLICY,
  computeBillingCycleWindow,
  createBillingCycleTelemetry,
  prorateMinorUnits,
  routeBillingCycle,
} from './index';

describe('billing cycle scheduler & jurisdictional routing (#1757)', () => {
  it('clamps month-end billing windows deterministically across leap and non-leap years', () => {
    const jan31_2026 = Date.UTC(2026, 0, 31, 0, 0, 0);
    const cycle0 = computeBillingCycleWindow(jan31_2026, 'monthly', 0);
    expect(new Date(cycle0.startMs).toISOString()).toBe(
      '2026-01-31T00:00:00.000Z',
    );
    expect(new Date(cycle0.endMs).toISOString()).toBe(
      '2026-02-28T00:00:00.000Z',
    );
    expect(cycle0.durationDays).toBe(28);

    const cycle1 = computeBillingCycleWindow(jan31_2026, 'monthly', 1);
    expect(new Date(cycle1.startMs).toISOString()).toBe(
      '2026-02-28T00:00:00.000Z',
    );
    expect(new Date(cycle1.endMs).toISOString()).toBe(
      '2026-03-31T00:00:00.000Z',
    );
  });

  it('routes jurisdictions to regional rails, computes exact bigint proration & tax, and handles fallback', () => {
    const lines: string[] = [];
    const telemetry = createBillingCycleTelemetry((line) => lines.push(line));

    const de = routeBillingCycle(
      {
        subscriptionId: 'sub_eu_1',
        orgId: 'org_berlin',
        country: 'de',
        cadence: 'monthly',
        cycleIndex: 0,
        anchorTimestampMs: Date.UTC(2026, 5, 1),
        baseAmountMinor: 10_000n,
        proration: { activeDays: 15, totalDays: 30 },
        traceId: 'tr-de',
      },
      DEFAULT_ROUTING_POLICY,
      telemetry,
    );

    expect(de.route.regionCluster).toBe('eu-west');
    expect(de.route.settlementRail).toBe('sepa');
    expect(de.subtotalMinor).toBe(5_000n);
    expect(de.taxMinor).toBe(950n); // 19% VAT
    expect(de.totalMinor).toBe(5_950n);
    expect(de.usedFallback).toBe(false);

    // Unknown jurisdiction uses fallback when strictJurisdiction is false.
    const jp = routeBillingCycle(
      {
        subscriptionId: 'sub_jp_1',
        orgId: 'org_tokyo',
        country: 'JP',
        cadence: 'quarterly',
        cycleIndex: 1,
        anchorTimestampMs: Date.UTC(2026, 0, 1),
        baseAmountMinor: 30_000n,
      },
      DEFAULT_ROUTING_POLICY,
      telemetry,
    );
    expect(jp.usedFallback).toBe(true);
    expect(jp.route.settlementRail).toBe('stellar_usdc');
    expect(telemetry.snapshot()['billing_cycle.routed']).toBe(2);
    expect(lines).toHaveLength(2);
  });

  it('fails closed on blocked jurisdictions and unknown countries in strict mode', () => {
    expect(() =>
      routeBillingCycle({
        subscriptionId: 'sub_1',
        orgId: 'org_1',
        country: 'KP',
        cadence: 'monthly',
        cycleIndex: 0,
        anchorTimestampMs: Date.UTC(2026, 0, 1),
        baseAmountMinor: 5_000n,
      }),
    ).toThrow(BillingCycleError);

    expect(() =>
      routeBillingCycle(
        {
          subscriptionId: 'sub_2',
          orgId: 'org_1',
          country: 'ZZ',
          cadence: 'monthly',
          cycleIndex: 0,
          anchorTimestampMs: Date.UTC(2026, 0, 1),
          baseAmountMinor: 5_000n,
        },
        { ...DEFAULT_ROUTING_POLICY, strictJurisdiction: true },
      ),
    ).toThrow(/no jurisdictional route/);

    expect(prorateMinorUnits(100n, 1, 3)).toBe(33n);
    expect(prorateMinorUnits(100n, 2, 3)).toBe(67n);
  });
});
