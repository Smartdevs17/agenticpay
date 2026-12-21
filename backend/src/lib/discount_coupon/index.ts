/**
 * Shared discount coupon core (#1771).
 *
 * Dependency free (no imports, no clock, no crypto) with bigint minor unit
 * arithmetic, so the same logic can be embedded in constrained targets and
 * reused by the webhook receiver (`backend/src/webhooks/discount_coupon.ts`).
 */

export type CouponKind = 'percent' | 'fixed';

export interface CouponDefinition {
  code: string;
  kind: CouponKind;
  /** 1..100 when kind is percent. */
  percent?: number;
  /** Positive minor units when kind is fixed. */
  fixedMinor?: bigint;
  /** Optional currency guard; fixed coupons must set it. */
  currency?: string;
  minSubtotalMinor?: bigint;
  maxDiscountMinor?: bigint;
  /** Unix seconds. */
  startsAt?: number;
  expiresAt?: number;
  maxRedemptions?: number;
}

export type CouponErrorCode =
  | 'INVALID_DEFINITION'
  | 'INVALID_REQUEST'
  | 'NOT_STARTED'
  | 'EXPIRED'
  | 'CURRENCY_MISMATCH'
  | 'BELOW_MINIMUM'
  | 'USAGE_LIMIT_REACHED';

export class CouponDefinitionError extends Error {
  readonly code: CouponErrorCode;

  constructor(code: CouponErrorCode, message: string) {
    super(message);
    this.name = 'CouponDefinitionError';
    this.code = code;
  }
}

const CODE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;
const CURRENCY = /^[A-Z]{3}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,18})$/;

function fail(code: CouponErrorCode, message: string): never {
  throw new CouponDefinitionError(code, message);
}

function toMinor(value: unknown, field: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) fail('INVALID_DEFINITION', `${field} must not be negative`);
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && AMOUNT.test(value)) return BigInt(value);
  fail('INVALID_DEFINITION', `${field} must be a non-negative integer in minor units`);
}

export function validateCouponDefinition(input: unknown): CouponDefinition {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    fail('INVALID_DEFINITION', 'coupon definition must be an object');
  }
  const data = input as Record<string, unknown>;
  if (typeof data.code !== 'string' || !CODE.test(data.code)) {
    fail('INVALID_DEFINITION', 'code must be 3-32 uppercase letters, digits, `_` or `-`');
  }
  if (data.kind !== 'percent' && data.kind !== 'fixed') fail('INVALID_DEFINITION', 'kind must be percent or fixed');
  const definition: CouponDefinition = { code: data.code, kind: data.kind };

  if (data.kind === 'percent') {
    if (typeof data.percent !== 'number' || !Number.isInteger(data.percent) || data.percent < 1 || data.percent > 100) {
      fail('INVALID_DEFINITION', 'percent must be an integer from 1 to 100');
    }
    definition.percent = data.percent;
    if (data.fixedMinor !== undefined) fail('INVALID_DEFINITION', 'percent coupon must not set fixedMinor');
  } else {
    const fixed = toMinor(data.fixedMinor, 'fixedMinor');
    if (fixed <= 0n) fail('INVALID_DEFINITION', 'fixedMinor must be greater than zero');
    definition.fixedMinor = fixed;
    if (data.percent !== undefined) fail('INVALID_DEFINITION', 'fixed coupon must not set percent');
  }

  if (data.currency !== undefined) {
    if (typeof data.currency !== 'string' || !CURRENCY.test(data.currency)) {
      fail('INVALID_DEFINITION', 'currency must be a 3-letter uppercase code');
    }
    definition.currency = data.currency;
  } else if (data.kind === 'fixed') {
    fail('INVALID_DEFINITION', 'fixed coupon requires currency');
  }

  if (data.minSubtotalMinor !== undefined) definition.minSubtotalMinor = toMinor(data.minSubtotalMinor, 'minSubtotalMinor');
  if (data.maxDiscountMinor !== undefined) {
    if (data.kind !== 'percent') fail('INVALID_DEFINITION', 'maxDiscountMinor only applies to percent coupons');
    const max = toMinor(data.maxDiscountMinor, 'maxDiscountMinor');
    if (max <= 0n) fail('INVALID_DEFINITION', 'maxDiscountMinor must be greater than zero');
    definition.maxDiscountMinor = max;
  }
  for (const field of ['startsAt', 'expiresAt'] as const) {
    const value = data[field];
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        fail('INVALID_DEFINITION', `${field} must be a unix timestamp in seconds`);
      }
      definition[field] = value;
    }
  }
  if (definition.startsAt !== undefined && definition.expiresAt !== undefined && definition.expiresAt <= definition.startsAt) {
    fail('INVALID_DEFINITION', 'expiresAt must be after startsAt');
  }
  if (data.maxRedemptions !== undefined) {
    if (typeof data.maxRedemptions !== 'number' || !Number.isSafeInteger(data.maxRedemptions) || data.maxRedemptions < 1) {
      fail('INVALID_DEFINITION', 'maxRedemptions must be a positive integer');
    }
    definition.maxRedemptions = data.maxRedemptions;
  }
  return definition;
}

export interface CouponEvaluationInput {
  subtotalMinor: bigint | string | number;
  currency: string;
  nowSeconds: number;
}

export type CouponEvaluation =
  | { ok: true; discountMinor: bigint; totalMinor: bigint }
  | { ok: false; code: CouponErrorCode; message: string };

/** Compute the discount and total, in integer minor units. */
export function discountFor(definition: CouponDefinition, subtotalMinor: bigint): bigint {
  let discount = definition.kind === 'percent'
    ? (subtotalMinor * BigInt(definition.percent ?? 0)) / 100n
    : (definition.fixedMinor ?? 0n);
  if (definition.maxDiscountMinor !== undefined && discount > definition.maxDiscountMinor) {
    discount = definition.maxDiscountMinor;
  }
  return discount > subtotalMinor ? subtotalMinor : discount;
}

/** Validate the request against the coupon window, currency and minimum. */
export function evaluateCoupon(definition: CouponDefinition, input: CouponEvaluationInput): CouponEvaluation {
  const subtotal = toMinor(input.subtotalMinor, 'subtotalMinor');
  if (typeof input.currency !== 'string' || !CURRENCY.test(input.currency)) {
    fail('INVALID_REQUEST', 'currency must be a 3-letter uppercase code');
  }
  if (!Number.isSafeInteger(input.nowSeconds) || input.nowSeconds < 0) {
    fail('INVALID_REQUEST', 'nowSeconds must be a unix timestamp in seconds');
  }
  if (definition.startsAt !== undefined && input.nowSeconds < definition.startsAt) {
    return { ok: false, code: 'NOT_STARTED', message: `coupon ${definition.code} is not active yet` };
  }
  if (definition.expiresAt !== undefined && input.nowSeconds >= definition.expiresAt) {
    return { ok: false, code: 'EXPIRED', message: `coupon ${definition.code} has expired` };
  }
  if (definition.currency !== undefined && definition.currency !== input.currency) {
    return { ok: false, code: 'CURRENCY_MISMATCH', message: `coupon ${definition.code} applies to ${definition.currency}` };
  }
  if (definition.minSubtotalMinor !== undefined && subtotal < definition.minSubtotalMinor) {
    return { ok: false, code: 'BELOW_MINIMUM', message: `subtotal is below ${definition.minSubtotalMinor} minor units` };
  }
  const discountMinor = discountFor(definition, subtotal);
  return { ok: true, discountMinor, totalMinor: subtotal - discountMinor };
}
