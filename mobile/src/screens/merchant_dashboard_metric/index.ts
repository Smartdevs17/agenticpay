/**
 * Merchant dashboard metric projector with deterministic replay (#1751).
 *
 * Replays payment lifecycle events in canonical `(occurredAtMs, sequence, eventId)`
 * order with `eventId` deduplication and exact `bigint` minor-unit arithmetic so
 * any permutation or duplicate delivery produces a bit-identical metric snapshot
 * and deterministic replay digest.
 */

export type MerchantMetricEventType =
  | 'payment_settled'
  | 'payment_refunded'
  | 'chargeback_opened'
  | 'payment_failed';

export interface MerchantMetricEvent {
  readonly eventId: string;
  readonly merchantId: string;
  readonly sequence: number;
  readonly occurredAtMs: number;
  readonly type: MerchantMetricEventType;
  readonly currency: string;
  /** Non-negative integer minor units as decimal string or bigint. */
  readonly amountMinor: string | bigint;
}

export interface CurrencyMetricTotals {
  readonly currency: string;
  readonly settledCount: number;
  readonly failedCount: number;
  readonly refundedCount: number;
  readonly chargebackCount: number;
  readonly grossVolumeMinor: string;
  readonly refundedVolumeMinor: string;
  readonly chargebackVolumeMinor: string;
  readonly netVolumeMinor: string;
  /** Settled / (settled + failed) in integer basis points (0..10000). */
  readonly successRateBps: number;
}

export interface MerchantDashboardMetricSnapshot {
  readonly version: 1;
  readonly merchantId: string;
  readonly eventsApplied: number;
  readonly duplicatesSkipped: number;
  readonly lastSequence: number;
  readonly lastOccurredAtMs: number | null;
  readonly replayDigest: string;
  readonly byCurrency: readonly CurrencyMetricTotals[];
}

export interface MerchantMetricReplayTelemetry {
  readonly event: 'merchant_dashboard_metric.replayed';
  readonly merchantId: string;
  readonly eventsApplied: number;
  readonly duplicatesSkipped: number;
  readonly replayDigest: string;
}

export class MerchantMetricReplayError extends Error {
  readonly code: 'INVALID_EVENT' | 'MERCHANT_MISMATCH';

  constructor(code: 'INVALID_EVENT' | 'MERCHANT_MISMATCH', message: string) {
    super(message);
    this.name = 'MerchantMetricReplayError';
    this.code = code;
  }
}

const VALID_TYPES: readonly MerchantMetricEventType[] = [
  'payment_settled',
  'payment_refunded',
  'chargeback_opened',
  'payment_failed',
];
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,18})$/;

function parseMinor(value: string | bigint, eventId: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new MerchantMetricReplayError('INVALID_EVENT', `negative amountMinor on ${eventId}`);
    }
    return value;
  }
  if (typeof value === 'string' && AMOUNT_PATTERN.test(value)) {
    return BigInt(value);
  }
  throw new MerchantMetricReplayError('INVALID_EVENT', `invalid amountMinor on ${eventId}`);
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function replayMerchantMetricEvents(
  merchantId: string,
  events: readonly MerchantMetricEvent[],
  options: {
    onTelemetry?: (event: MerchantMetricReplayTelemetry) => void;
  } = {},
): MerchantDashboardMetricSnapshot {
  if (typeof merchantId !== 'string' || !merchantId.trim()) {
    throw new MerchantMetricReplayError('INVALID_EVENT', 'merchantId is required');
  }
  const safeMerchant = merchantId.trim();

  // Deduplicate by eventId, validate strictly, then sort canonically
  const seen = new Set<string>();
  let duplicatesSkipped = 0;
  const unique: Array<{
    eventId: string;
    sequence: number;
    occurredAtMs: number;
    type: MerchantMetricEventType;
    currency: string;
    amount: bigint;
  }> = [];

  for (const evt of events) {
    if (!evt || typeof evt.eventId !== 'string' || !evt.eventId.trim()) {
      throw new MerchantMetricReplayError('INVALID_EVENT', 'eventId must be a non-empty string');
    }
    if (evt.merchantId !== safeMerchant) {
      throw new MerchantMetricReplayError(
        'MERCHANT_MISMATCH',
        `event ${evt.eventId} belongs to merchant "${evt.merchantId}", expected "${safeMerchant}"`,
      );
    }
    if (!VALID_TYPES.includes(evt.type)) {
      throw new MerchantMetricReplayError('INVALID_EVENT', `invalid event type "${String(evt.type)}"`);
    }
    if (!Number.isSafeInteger(evt.sequence) || evt.sequence < 0) {
      throw new MerchantMetricReplayError('INVALID_EVENT', `invalid sequence on ${evt.eventId}`);
    }
    if (!Number.isFinite(evt.occurredAtMs) || evt.occurredAtMs < 0) {
      throw new MerchantMetricReplayError('INVALID_EVENT', `invalid occurredAtMs on ${evt.eventId}`);
    }
    if (typeof evt.currency !== 'string' || !CURRENCY_PATTERN.test(evt.currency)) {
      throw new MerchantMetricReplayError('INVALID_EVENT', `invalid currency on ${evt.eventId}`);
    }
    const amount = parseMinor(evt.amountMinor, evt.eventId);

    if (seen.has(evt.eventId)) {
      duplicatesSkipped += 1;
      continue;
    }
    seen.add(evt.eventId);
    unique.push({
      eventId: evt.eventId,
      sequence: evt.sequence,
      occurredAtMs: evt.occurredAtMs,
      type: evt.type,
      currency: evt.currency,
      amount,
    });
  }

  unique.sort(
    (a, b) =>
      a.occurredAtMs - b.occurredAtMs ||
      a.sequence - b.sequence ||
      a.eventId.localeCompare(b.eventId),
  );

  const buckets = new Map<
    string,
    {
      settledCount: number;
      failedCount: number;
      refundedCount: number;
      chargebackCount: number;
      gross: bigint;
      refunded: bigint;
      chargeback: bigint;
    }
  >();

  let lastSequence = 0;
  let lastOccurredAtMs: number | null = null;

  for (const item of unique) {
    let bucket = buckets.get(item.currency);
    if (!bucket) {
      bucket = {
        settledCount: 0,
        failedCount: 0,
        refundedCount: 0,
        chargebackCount: 0,
        gross: 0n,
        refunded: 0n,
        chargeback: 0n,
      };
      buckets.set(item.currency, bucket);
    }

    switch (item.type) {
      case 'payment_settled':
        bucket.settledCount += 1;
        bucket.gross += item.amount;
        break;
      case 'payment_failed':
        bucket.failedCount += 1;
        break;
      case 'payment_refunded':
        bucket.refundedCount += 1;
        bucket.refunded += item.amount;
        break;
      case 'chargeback_opened':
        bucket.chargebackCount += 1;
        bucket.chargeback += item.amount;
        break;
    }

    if (item.sequence > lastSequence) lastSequence = item.sequence;
    if (lastOccurredAtMs === null || item.occurredAtMs > lastOccurredAtMs) {
      lastOccurredAtMs = item.occurredAtMs;
    }
  }

  const byCurrency: CurrencyMetricTotals[] = [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, b]) => {
      const totalAttempts = b.settledCount + b.failedCount;
      const successRateBps =
        totalAttempts === 0 ? 0 : Math.floor((b.settledCount * 10_000) / totalAttempts);
      const net = b.gross - b.refunded - b.chargeback;
      return Object.freeze({
        currency,
        settledCount: b.settledCount,
        failedCount: b.failedCount,
        refundedCount: b.refundedCount,
        chargebackCount: b.chargebackCount,
        grossVolumeMinor: b.gross.toString(),
        refundedVolumeMinor: b.refunded.toString(),
        chargebackVolumeMinor: b.chargeback.toString(),
        netVolumeMinor: net.toString(),
        successRateBps,
      });
    });

  const digestInput = JSON.stringify({
    merchantId: safeMerchant,
    eventsApplied: unique.length,
    lastSequence,
    lastOccurredAtMs,
    byCurrency,
  });
  const replayDigest = fnv1aHex(digestInput);

  options.onTelemetry?.({
    event: 'merchant_dashboard_metric.replayed',
    merchantId: safeMerchant,
    eventsApplied: unique.length,
    duplicatesSkipped,
    replayDigest,
  });

  return Object.freeze({
    version: 1,
    merchantId: safeMerchant,
    eventsApplied: unique.length,
    duplicatesSkipped,
    lastSequence,
    lastOccurredAtMs,
    replayDigest,
    byCurrency: Object.freeze(byCurrency),
  });
}
