/**
 * Developer portal deterministic replay verifier for merchant dashboard metrics (#1751).
 */

import {
  replayMerchantMetricEvents,
  type MerchantDashboardMetricSnapshot,
  type MerchantMetricEvent,
} from '../../mobile/src/screens/merchant_dashboard_metric';

export interface MetricReplayVerificationResult {
  readonly matched: boolean;
  readonly expectedDigest: string;
  readonly replayedDigest: string;
  readonly replayed: MerchantDashboardMetricSnapshot;
  readonly mismatches: readonly string[];
}

export function verifyDeterministicMetricReplay(
  merchantId: string,
  expectedSnapshot: MerchantDashboardMetricSnapshot,
  eventLog: readonly MerchantMetricEvent[],
  options: {
    onTelemetry?: (event: {
      event: 'portal.merchant_metric_replay.verified';
      merchantId: string;
      matched: boolean;
      expectedDigest: string;
      replayedDigest: string;
      mismatchCount: number;
    }) => void;
  } = {},
): MetricReplayVerificationResult {
  const replayed = replayMerchantMetricEvents(merchantId, eventLog);
  const mismatches: string[] = [];

  if (expectedSnapshot.replayDigest !== replayed.replayDigest) {
    mismatches.push(
      `digest mismatch: expected ${expectedSnapshot.replayDigest}, replayed ${replayed.replayDigest}`,
    );
  }
  if (expectedSnapshot.eventsApplied !== replayed.eventsApplied) {
    mismatches.push(
      `eventsApplied mismatch: expected ${expectedSnapshot.eventsApplied}, replayed ${replayed.eventsApplied}`,
    );
  }

  const expectedByCurrency = new Map(expectedSnapshot.byCurrency.map((c) => [c.currency, c]));
  const replayedByCurrency = new Map(replayed.byCurrency.map((c) => [c.currency, c]));
  const allCurrencies = new Set([...expectedByCurrency.keys(), ...replayedByCurrency.keys()]);

  for (const currency of [...allCurrencies].sort()) {
    const exp = expectedByCurrency.get(currency);
    const rep = replayedByCurrency.get(currency);
    if (!exp || !rep) {
      mismatches.push(`currency ${currency} missing from ${!exp ? 'expected' : 'replayed'} snapshot`);
      continue;
    }
    if (exp.netVolumeMinor !== rep.netVolumeMinor) {
      mismatches.push(
        `${currency} netVolumeMinor drift: expected ${exp.netVolumeMinor}, replayed ${rep.netVolumeMinor}`,
      );
    }
    if (exp.successRateBps !== rep.successRateBps) {
      mismatches.push(
        `${currency} successRateBps drift: expected ${exp.successRateBps}, replayed ${rep.successRateBps}`,
      );
    }
  }

  const matched = mismatches.length === 0;
  options.onTelemetry?.({
    event: 'portal.merchant_metric_replay.verified',
    merchantId,
    matched,
    expectedDigest: expectedSnapshot.replayDigest,
    replayedDigest: replayed.replayDigest,
    mismatchCount: mismatches.length,
  });

  return Object.freeze({
    matched,
    expectedDigest: expectedSnapshot.replayDigest,
    replayedDigest: replayed.replayDigest,
    replayed,
    mismatches: Object.freeze(mismatches),
  });
}
