/**
 * Discount coupon webhook receiver (#1771).
 *
 * Providers and checkout services report coupon redemptions and voids here.
 * The receiver verifies the HMAC signature, dispatches each event type to a
 * strategy, evaluates the coupon with the shared core
 * (`backend/src/lib/discount_coupon/index.ts`) and tracks usage so the
 * `maxRedemptions` limit is enforced across deliveries.
 *
 *   x-discount-coupon-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
 *
 * Redemptions are idempotent by `redemptionId`; event ids are processed once
 * and a retry returns the original result with `duplicate: true`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  CouponDefinitionError,
  evaluateCoupon,
  validateCouponDefinition,
  type CouponDefinition,
  type CouponEvaluation,
} from '../lib/discount_coupon/index.js';

export const DISCOUNT_COUPON_SIGNATURE_HEADER = 'x-discount-coupon-signature';
export const DISCOUNT_COUPON_TOLERANCE_SECONDS = 300;
export const MIN_DISCOUNT_COUPON_SECRET_LENGTH = 32;
export const MAX_DISCOUNT_COUPON_BODY_BYTES = 16 * 1024;

const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY = /^[A-Z]{3}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,18})$/;

export type CouponWebhookStatus = 200 | 400 | 401 | 404 | 409 | 413 | 422 | 500 | 503;

export interface CouponWebhookResult {
  status: CouponWebhookStatus;
  duplicate?: boolean;
  body: Record<string, unknown>;
}

export interface CouponRedemptionRecord {
  redemptionId: string;
  eventId: string;
  code: string;
  orderId: string;
  customerId: string;
  currency: string;
  subtotalMinor: string;
  discountMinor: string;
  totalMinor: string;
  redeemedAt: number;
  status: 'active' | 'voided';
  voidReason?: string;
}

export interface DiscountCouponMetrics {
  received: number;
  applied: Record<string, number>;
  refused: Record<string, number>;
  duplicates: number;
  signatureRejected: Record<string, number>;
}

export interface DiscountCouponWebhookOptions {
  /** Secrets, newest first. Defaults to DISCOUNT_COUPON_WEBHOOK_SECRETS. */
  secrets?: readonly string[];
  /** Coupon definitions available for redemption. */
  coupons?: readonly CouponDefinition[] | readonly unknown[];
  now?: () => number;
  log?: (line: string) => void;
  toleranceSeconds?: number;
  maxRememberedEvents?: number;
}

function failed(status: CouponWebhookStatus, code: string, extra: Record<string, unknown> = {}): CouponWebhookResult {
  return { status, body: { error: { code, ...extra } } };
}

export function parseDiscountCouponSecrets(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= MIN_DISCOUNT_COUPON_SECRET_LENGTH);
}

export function signDiscountCouponPayload(secret: string, rawBody: string, timestampSeconds: number): string {
  const mac = createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`).digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export type DiscountCouponSignatureResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' | 'unconfigured' };

export function verifyDiscountCouponSignature(
  header: string | undefined,
  rawBody: string | undefined,
  secrets: readonly string[],
  nowSeconds: number,
  toleranceSeconds = DISCOUNT_COUPON_TOLERANCE_SECONDS,
): DiscountCouponSignatureResult {
  if (secrets.length === 0) return { ok: false, reason: 'unconfigured' };
  if (!header || rawBody === undefined) return { ok: false, reason: 'missing' };
  if (header.length > 1024) return { ok: false, reason: 'malformed' };
  let timestamp: number | undefined;
  const candidates: Buffer[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.trim().split('=', 2);
    if (key === 't' && /^\d{1,12}$/.test(value ?? '')) timestamp = Number(value);
    else if (key === 'v1' && HEX64.test(value ?? '')) candidates.push(Buffer.from(value, 'hex'));
  }
  if (timestamp === undefined || candidates.length === 0 || candidates.length > 4) return { ok: false, reason: 'malformed' };
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return { ok: false, reason: 'stale' };
  for (const secret of secrets) {
    const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
    if (candidates.some((candidate) => timingSafeEqual(candidate, expected))) return { ok: true, timestamp };
  }
  return { ok: false, reason: 'mismatch' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class DiscountCouponWebhookReceiver {
  readonly metrics: DiscountCouponMetrics = { received: 0, applied: {}, refused: {}, duplicates: 0, signatureRejected: {} };
  private readonly secrets: readonly string[];
  private readonly coupons = new Map<string, CouponDefinition>();
  private readonly redemptions = new Map<string, CouponRedemptionRecord>();
  private readonly seen = new Map<string, { status: CouponWebhookStatus; body: Record<string, unknown> }>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly toleranceSeconds: number;
  private readonly maxRememberedEvents: number;

  constructor(options: DiscountCouponWebhookOptions = {}) {
    this.secrets = options.secrets ?? parseDiscountCouponSecrets(process.env.DISCOUNT_COUPON_WEBHOOK_SECRETS);
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line: string) => console.info(line));
    this.toleranceSeconds = options.toleranceSeconds ?? DISCOUNT_COUPON_TOLERANCE_SECONDS;
    this.maxRememberedEvents = options.maxRememberedEvents ?? 50_000;
    for (const coupon of options.coupons ?? []) this.registerCoupon(coupon);
  }

  registerCoupon(coupon: unknown): this {
    const definition = validateCouponDefinition(coupon);
    this.coupons.set(definition.code, definition);
    return this;
  }

  getRedemption(redemptionId: string): CouponRedemptionRecord | undefined {
    const record = this.redemptions.get(redemptionId);
    return record ? { ...record } : undefined;
  }

  handle(rawBody: string | undefined, signatureHeader: string | undefined): CouponWebhookResult {
    this.metrics.received += 1;
    const nowSeconds = Math.floor(this.now() / 1000);
    if (typeof rawBody === 'string' && Buffer.byteLength(rawBody, 'utf8') > MAX_DISCOUNT_COUPON_BODY_BYTES) {
      return failed(413, 'REQUEST_TOO_LARGE');
    }
    const signature = verifyDiscountCouponSignature(signatureHeader, rawBody, this.secrets, nowSeconds, this.toleranceSeconds);
    if (!signature.ok) {
      this.metrics.signatureRejected[signature.reason] = (this.metrics.signatureRejected[signature.reason] ?? 0) + 1;
      const status: CouponWebhookStatus = signature.reason === 'unconfigured' ? 503 : 401;
      this.emit('discount_coupon.signature_rejected', { reason: signature.reason });
      return failed(status, signature.reason === 'unconfigured' ? 'WEBHOOK_UNCONFIGURED' : 'INVALID_SIGNATURE');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody!);
    } catch {
      return failed(400, 'INVALID_JSON');
    }
    if (!isRecord(parsed) || typeof parsed.id !== 'string' || !EVENT_ID.test(parsed.id) || typeof parsed.type !== 'string' || !isRecord(parsed.data)) {
      return failed(400, 'INVALID_EVENT');
    }
    const previous = this.seen.get(parsed.id);
    if (previous) {
      this.metrics.duplicates += 1;
      this.emit('discount_coupon.duplicate', { eventId: parsed.id, type: parsed.type });
      return { status: previous.status, duplicate: true, body: previous.body };
    }

    const result = parsed.type === 'coupon.redeemed'
      ? this.onRedeemed(parsed.id, parsed.data, nowSeconds)
      : parsed.type === 'coupon.voided'
        ? this.onVoided(parsed.data)
        : failed(400, 'INVALID_EVENT', { reason: 'unknown_type' });

    const errorCode = String((result.body.error as { code?: unknown } | undefined)?.code ?? result.status);
    if (result.status === 200) {
      this.metrics.applied[parsed.type] = (this.metrics.applied[parsed.type] ?? 0) + 1;
      this.emit('discount_coupon.applied', { eventId: parsed.id, type: parsed.type });
    } else {
      this.metrics.refused[errorCode] = (this.metrics.refused[errorCode] ?? 0) + 1;
      this.emit('discount_coupon.refused', { eventId: parsed.id, type: parsed.type, reason: errorCode });
    }
    if (this.seen.size >= this.maxRememberedEvents) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(parsed.id, { status: result.status, body: result.body });
    return result;
  }

  private onRedeemed(eventId: string, data: Record<string, unknown>, nowSeconds: number): CouponWebhookResult {
    const { redemptionId, code, orderId, customerId, currency, subtotalMinor } = data;
    if (typeof redemptionId !== 'string' || !ID.test(redemptionId)
      || typeof orderId !== 'string' || !ID.test(orderId)
      || typeof customerId !== 'string' || !ID.test(customerId)
      || typeof code !== 'string' || typeof currency !== 'string' || !CURRENCY.test(currency)
      || typeof subtotalMinor !== 'string' || !AMOUNT.test(subtotalMinor)) {
      return failed(422, 'INVALID_EVENT');
    }
    const existing = this.redemptions.get(redemptionId);
    if (existing) {
      if (existing.code !== code || existing.orderId !== orderId) return failed(409, 'REDEMPTION_CONFLICT');
      return { status: 200, duplicate: true, body: { data: { redemptionId, status: existing.status } } };
    }
    const definition = this.coupons.get(code);
    if (!definition) return failed(404, 'COUPON_NOT_FOUND');

    const activeCount = [...this.redemptions.values()].filter((record) => record.code === code && record.status === 'active').length;
    if (definition.maxRedemptions !== undefined && activeCount >= definition.maxRedemptions) {
      return failed(409, 'USAGE_LIMIT_REACHED');
    }
    let evaluation: CouponEvaluation;
    try {
      evaluation = evaluateCoupon(definition, { subtotalMinor, currency, nowSeconds });
    } catch (err) {
      if (err instanceof CouponDefinitionError) return failed(422, err.code);
      return failed(500, 'INTERNAL_ERROR');
    }
    if (!evaluation.ok) return failed(409, evaluation.code, { message: evaluation.message });

    const record: CouponRedemptionRecord = {
      redemptionId,
      eventId,
      code,
      orderId,
      customerId,
      currency,
      subtotalMinor,
      discountMinor: evaluation.discountMinor.toString(),
      totalMinor: evaluation.totalMinor.toString(),
      redeemedAt: nowSeconds,
      status: 'active',
    };
    this.redemptions.set(redemptionId, record);
    return { status: 200, body: { data: { redemptionId, discountMinor: record.discountMinor, totalMinor: record.totalMinor } } };
  }

  private onVoided(data: Record<string, unknown>): CouponWebhookResult {
    const { redemptionId, reason } = data;
    if (typeof redemptionId !== 'string' || !ID.test(redemptionId)) return failed(422, 'INVALID_EVENT');
    if (reason !== undefined && (typeof reason !== 'string' || reason.length === 0 || reason.length > 200)) {
      return failed(422, 'INVALID_EVENT');
    }
    const record = this.redemptions.get(redemptionId);
    if (!record) return failed(404, 'REDEMPTION_NOT_FOUND');
    record.status = 'voided';
    if (typeof reason === 'string') record.voidReason = reason;
    return { status: 200, body: { data: { redemptionId, status: 'voided' } } };
  }

  private emit(event: string, fields: Record<string, unknown>): void {
    try {
      this.log(JSON.stringify({ service: 'discount-coupon-webhook', event, ...fields }));
    } catch {
      // Logging must never change the webhook response.
    }
  }
}
