/**
 * Discount coupon redemption and webhook fan-out (#1763).
 *
 * A coupon rule comes from a tenant plan (`packages/plan-dsl/discount_coupon.ts`).
 * `CouponLedger.redeem` applies the rule in integer minor units, enforces the
 * validity window, minimum subtotal, total and per-customer limits, and makes
 * redemption idempotent per order id: replaying the same order returns the
 * original application without consuming another use.
 *
 * `fanOutCouponEvent` sends the `discount_coupon.applied` event to every
 * fan-out target named by the coupon plan. Each target is delivered
 * independently, so one dead endpoint cannot block the others. Requests carry:
 *
 *   x-coupon-event: discount_coupon.applied
 *   x-coupon-delivery: <eventId>:<targetId>
 *   x-coupon-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
 *
 * Retryable failures (network error, 408, 425, 429, 5xx) are retried with
 * backoff. A caller supplied delivery log can suppress duplicate deliveries of
 * the same event to the same target.
 */
import type { DiscountCouponRule } from '../../plan-dsl/discount_coupon';

export const COUPON_WEBHOOK_EVENT_TYPE = 'discount_coupon.applied';
export const COUPON_SIGNATURE_HEADER = 'x-coupon-signature';
export const COUPON_EVENT_HEADER = 'x-coupon-event';
export const COUPON_DELIVERY_HEADER = 'x-coupon-delivery';
export const MIN_COUPON_WEBHOOK_SECRET_LENGTH = 32;
export const DEFAULT_FANOUT_ATTEMPTS = 3;
export const DEFAULT_FANOUT_TIMEOUT_MS = 5_000;
export const DEFAULT_FANOUT_BACKOFF_MS = 100;

const CURRENCY = /^[A-Z]{3}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TARGET_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,37})$/;
const RETRYABLE_STATUS = new Set([408, 425, 429]);

export type CouponErrorCode =
  | 'INVALID_REDEMPTION'
  | 'COUPON_NOT_ACTIVE'
  | 'COUPON_EXPIRED'
  | 'CURRENCY_MISMATCH'
  | 'BELOW_MINIMUM'
  | 'USAGE_LIMIT_REACHED'
  | 'CUSTOMER_LIMIT_REACHED';

export class CouponError extends Error {
  readonly code: CouponErrorCode;

  constructor(code: CouponErrorCode, message: string) {
    super(message);
    this.name = 'CouponError';
    this.code = code;
  }
}

function fail(code: CouponErrorCode, message: string): never {
  throw new CouponError(code, message);
}

export interface CouponRedemptionInput {
  couponCode: string;
  orderId: string;
  customerId: string;
  currency: string;
  subtotalMinor: bigint | string;
  nowSeconds: number;
}

export interface CouponApplication {
  couponCode: string;
  orderId: string;
  customerId: string;
  currency: string;
  subtotalMinor: bigint;
  discountMinor: bigint;
  totalMinor: bigint;
}

function toSubtotal(value: bigint | string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) fail('INVALID_REDEMPTION', 'subtotalMinor must not be negative');
    return value;
  }
  if (typeof value !== 'string' || !AMOUNT.test(value)) {
    fail('INVALID_REDEMPTION', 'subtotalMinor must be a non-negative integer string in minor units');
  }
  return BigInt(value);
}

export function calculateCouponDiscount(rule: DiscountCouponRule, subtotalMinor: bigint): bigint {
  let discount = rule.percent !== undefined ? (subtotalMinor * BigInt(rule.percent)) / 100n : (rule.fixedMinor ?? 0n);
  if (rule.maxDiscountMinor !== undefined && discount > rule.maxDiscountMinor) discount = rule.maxDiscountMinor;
  return discount > subtotalMinor ? subtotalMinor : discount;
}

interface StoredRedemption {
  fingerprint: string;
  application: CouponApplication;
}

/** In-memory ledger; callers persist usage in their database. */
export class CouponLedger {
  private readonly byOrder = new Map<string, StoredRedemption>();
  private readonly totalByCoupon = new Map<string, number>();
  private readonly byCouponCustomer = new Map<string, number>();

  redeem(rule: DiscountCouponRule, input: CouponRedemptionInput): CouponApplication {
    if (typeof input !== 'object' || input === null) fail('INVALID_REDEMPTION', 'redemption must be an object');
    if (!ID.test(String(input.orderId))) fail('INVALID_REDEMPTION', 'orderId is invalid');
    if (!ID.test(String(input.customerId))) fail('INVALID_REDEMPTION', 'customerId is invalid');
    if (typeof input.currency !== 'string' || !CURRENCY.test(input.currency)) {
      fail('INVALID_REDEMPTION', 'currency must be a 3-letter uppercase code');
    }
    if (!Number.isSafeInteger(input.nowSeconds) || input.nowSeconds < 0) {
      fail('INVALID_REDEMPTION', 'nowSeconds must be a unix timestamp');
    }
    if (input.couponCode !== rule.code) fail('INVALID_REDEMPTION', 'coupon code does not match the rule');
    const subtotal = toSubtotal(input.subtotalMinor);
    const fingerprint = `${rule.code}|${input.customerId}|${input.currency}|${subtotal.toString()}`;

    const existing = this.byOrder.get(input.orderId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        fail('INVALID_REDEMPTION', 'order was already redeemed with different coupon inputs');
      }
      return { ...existing.application };
    }

    if (rule.startsAt !== undefined && input.nowSeconds < rule.startsAt) fail('COUPON_NOT_ACTIVE', 'coupon is not active yet');
    if (rule.expiresAt !== undefined && input.nowSeconds >= rule.expiresAt) fail('COUPON_EXPIRED', 'coupon has expired');
    if (rule.currency !== undefined && rule.currency !== input.currency) {
      fail('CURRENCY_MISMATCH', `coupon applies to ${rule.currency}, got ${input.currency}`);
    }
    if (rule.minSubtotalMinor !== undefined && subtotal < rule.minSubtotalMinor) {
      fail('BELOW_MINIMUM', `subtotal is below the coupon minimum of ${rule.minSubtotalMinor}`);
    }
    const total = this.totalByCoupon.get(rule.code) ?? 0;
    if (rule.maxRedemptions !== undefined && total >= rule.maxRedemptions) {
      fail('USAGE_LIMIT_REACHED', `coupon ${rule.code} reached its redemption limit`);
    }
    const customerKey = `${rule.code}:${input.customerId}`;
    const customerTotal = this.byCouponCustomer.get(customerKey) ?? 0;
    if (rule.perCustomerLimit !== undefined && customerTotal >= rule.perCustomerLimit) {
      fail('CUSTOMER_LIMIT_REACHED', `customer reached the limit for coupon ${rule.code}`);
    }

    const discountMinor = calculateCouponDiscount(rule, subtotal);
    const application: CouponApplication = {
      couponCode: rule.code,
      orderId: input.orderId,
      customerId: input.customerId,
      currency: input.currency,
      subtotalMinor: subtotal,
      discountMinor,
      totalMinor: subtotal - discountMinor,
    };
    this.byOrder.set(input.orderId, { fingerprint, application: { ...application } });
    this.totalByCoupon.set(rule.code, total + 1);
    this.byCouponCustomer.set(customerKey, customerTotal + 1);
    return application;
  }

  totalRedemptions(code: string): number {
    return this.totalByCoupon.get(code) ?? 0;
  }

  customerRedemptions(code: string, customerId: string): number {
    return this.byCouponCustomer.get(`${code}:${customerId}`) ?? 0;
  }
}

export interface CouponWebhookEvent {
  id: string;
  type: typeof COUPON_WEBHOOK_EVENT_TYPE;
  couponCode: string;
  orderId: string;
  customerId: string;
  currency: string;
  subtotalMinor: string;
  discountMinor: string;
  totalMinor: string;
  occurredAt: number;
}

export function createCouponAppliedEvent(application: CouponApplication, nowSeconds: number): CouponWebhookEvent {
  return {
    id: `cev_${application.couponCode}_${application.orderId}`,
    type: COUPON_WEBHOOK_EVENT_TYPE,
    couponCode: application.couponCode,
    orderId: application.orderId,
    customerId: application.customerId,
    currency: application.currency,
    subtotalMinor: application.subtotalMinor.toString(),
    discountMinor: application.discountMinor.toString(),
    totalMinor: application.totalMinor.toString(),
    occurredAt: nowSeconds,
  };
}

export interface CouponWebhookTarget {
  id: string;
  url: string;
  /** Per-target HMAC secret, at least 32 characters. */
  secret: string;
}

export interface CouponDeliveryLog {
  seen(deliveryId: string): Promise<boolean> | boolean;
  markDelivered(deliveryId: string): Promise<void> | void;
}

export type CouponDeliveryStatus = 'delivered' | 'duplicate' | 'failed';

export interface CouponDeliveryResult {
  targetId: string;
  deliveryId: string;
  status: CouponDeliveryStatus;
  attempts: number;
  statusCode?: number;
  error?: string;
}

export interface CouponFanoutResult {
  eventId: string;
  deliveries: CouponDeliveryResult[];
  delivered: number;
  duplicates: number;
  failed: number;
}

export interface CouponFanoutDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxAttempts?: number;
  timeoutMs?: number;
  backoffMs?: number;
  deliveryLog?: CouponDeliveryLog;
  log?: (line: string) => void;
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function signCouponPayload(secret: string, body: string, timestampSeconds: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestampSeconds}.${body}`)));
  return `t=${timestampSeconds},v1=${mac}`;
}

function validateTargets(targets: readonly CouponWebhookTarget[]): void {
  if (!Array.isArray(targets) || targets.length === 0) throw new Error('fan-out requires at least one target');
  const seen = new Set<string>();
  for (const target of targets) {
    if (!target || typeof target !== 'object') throw new Error('invalid fan-out target');
    if (!TARGET_ID.test(target.id)) throw new Error(`invalid target id: ${String(target.id).slice(0, 32)}`);
    if (seen.has(target.id)) throw new Error(`duplicate target id: ${target.id}`);
    seen.add(target.id);
    if (typeof target.url !== 'string' || !/^https:\/\//.test(target.url)) {
      throw new Error(`target ${target.id} must use an https url`);
    }
    if (typeof target.secret !== 'string' || target.secret.length < MIN_COUPON_WEBHOOK_SECRET_LENGTH) {
      throw new Error(`target ${target.id} secret must be at least ${MIN_COUPON_WEBHOOK_SECRET_LENGTH} characters`);
    }
  }
}

async function deliverToTarget(
  event: CouponWebhookEvent,
  body: string,
  target: CouponWebhookTarget,
  deps: CouponFanoutDeps,
  fetchImpl: typeof fetch,
): Promise<CouponDeliveryResult> {
  const maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_FANOUT_ATTEMPTS);
  const backoffMs = deps.backoffMs ?? DEFAULT_FANOUT_BACKOFF_MS;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_FANOUT_TIMEOUT_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const deliveryId = `${event.id}:${target.id}`;

  if (await deps.deliveryLog?.seen(deliveryId)) {
    return { targetId: target.id, deliveryId, status: 'duplicate', attempts: 0 };
  }

  let attempts = 0;
  let lastError: string | undefined;
  let lastStatus: number | undefined;
  while (attempts < maxAttempts) {
    attempts += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const signature = await signCouponPayload(target.secret, body, now());
      const response = await fetchImpl(target.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [COUPON_EVENT_HEADER]: event.type,
          [COUPON_DELIVERY_HEADER]: deliveryId,
          [COUPON_SIGNATURE_HEADER]: signature,
        },
        body,
        signal: controller.signal,
      });
      lastStatus = response.status;
      if (response.status >= 200 && response.status < 300) {
        await deps.deliveryLog?.markDelivered(deliveryId);
        return { targetId: target.id, deliveryId, status: 'delivered', attempts, statusCode: response.status };
      }
      lastError = `target returned ${response.status}`;
      if (!(response.status >= 500 || RETRYABLE_STATUS.has(response.status))) {
        return { targetId: target.id, deliveryId, status: 'failed', attempts, statusCode: response.status, error: lastError };
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }
    if (attempts < maxAttempts) await sleep(backoffMs * 2 ** (attempts - 1));
  }
  return { targetId: target.id, deliveryId, status: 'failed', attempts, statusCode: lastStatus, error: lastError };
}

/**
 * Fan one coupon event out to all targets in parallel. A failure on one target
 * never prevents delivery to the others.
 */
export async function fanOutCouponEvent(
  event: CouponWebhookEvent,
  targets: readonly CouponWebhookTarget[],
  deps: CouponFanoutDeps = {},
): Promise<CouponFanoutResult> {
  validateTargets(targets);
  const fetchImpl = deps.fetch ?? fetch;
  const body = JSON.stringify(event);
  const deliveries = await Promise.all(
    targets.map((target) => deliverToTarget(event, body, target, deps, fetchImpl)),
  );
  const result: CouponFanoutResult = {
    eventId: event.id,
    deliveries,
    delivered: deliveries.filter((delivery) => delivery.status === 'delivered').length,
    duplicates: deliveries.filter((delivery) => delivery.status === 'duplicate').length,
    failed: deliveries.filter((delivery) => delivery.status === 'failed').length,
  };
  const logger = deps.log ?? ((line: string) => console.info(line));
  logger(JSON.stringify({
    event: 'discount_coupon.fanout',
    eventId: event.id,
    couponCode: event.couponCode,
    delivered: result.delivered,
    duplicates: result.duplicates,
    failed: result.failed,
  }));
  for (const delivery of deliveries) {
    if (delivery.status === 'failed') {
      logger(JSON.stringify({
        event: 'discount_coupon.webhook_failed',
        eventId: event.id,
        targetId: delivery.targetId,
        attempts: delivery.attempts,
        statusCode: delivery.statusCode,
        error: delivery.error,
      }));
    }
  }
  return result;
}
