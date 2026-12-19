/**
 * Discount coupon plan DSL (#1763).
 *
 * A tenant publishes its coupon campaigns as a small line-based plan. Every
 * coupon also names the webhook targets that receive `discount_coupon.applied`
 * events for it, so fan-out is part of the reviewed plan and not an implicit
 * lookup at redemption time.
 *
 *   # SAVE10: 10 percent off, capped at 2000 minor units
 *   coupon SAVE10 percent=10 min_subtotal=5000 max_discount=2000 currency=USD max_redemptions=100 per_customer=1 expires=2027-01-01T00:00:00Z -> orders, analytics
 *   coupon FLAT5 fixed=500 currency=USD -> orders
 *
 * Rules:
 *   - Limits: 8 KB per plan, 32 coupons, 8 fan-out targets per coupon.
 *   - Exactly one of `percent` (1..100) or `fixed` (positive minor units).
 *   - `currency` is required for fixed coupons and optional for percent ones.
 *   - Unknown keys, duplicate keys, duplicate codes and duplicate targets are
 *     errors that name the source line.
 */

export const MAX_COUPON_PLAN_BYTES = 8 * 1024;
export const MAX_COUPONS = 32;
export const MAX_FANOUT_TARGETS = 8;

const CODE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;
const TARGET = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CURRENCY = /^[A-Z]{3}$/;
const UINT = /^(0|[1-9][0-9]{0,18})$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const RULE_KEYS = new Set([
  'percent',
  'fixed',
  'currency',
  'min_subtotal',
  'max_discount',
  'max_redemptions',
  'per_customer',
  'starts',
  'expires',
]);

export type CouponPlanErrorCode = 'PLAN_TOO_LARGE' | 'PLAN_SYNTAX' | 'DUPLICATE_COUPON';

export class CouponPlanError extends Error {
  readonly code: CouponPlanErrorCode;
  /** 1-based source line for plan errors. */
  readonly line?: number;

  constructor(code: CouponPlanErrorCode, message: string, line?: number) {
    super(line === undefined ? message : `line ${line}: ${message}`);
    this.name = 'CouponPlanError';
    this.code = code;
    this.line = line;
  }
}

export interface DiscountCouponRule {
  code: string;
  /** 1..100 when the coupon is a percentage discount. */
  percent?: number;
  /** Fixed discount in minor units when the coupon is a fixed amount. */
  fixedMinor?: bigint;
  currency?: string;
  minSubtotalMinor?: bigint;
  maxDiscountMinor?: bigint;
  maxRedemptions?: number;
  perCustomerLimit?: number;
  /** Unix seconds. */
  startsAt?: number;
  /** Unix seconds. */
  expiresAt?: number;
  /** Webhook target ids that receive `discount_coupon.applied`. */
  fanout: readonly string[];
}

export interface DiscountCouponPlan {
  coupons: readonly DiscountCouponRule[];
}

function syntax(line: number, message: string): never {
  throw new CouponPlanError('PLAN_SYNTAX', message, line);
}

function parseUint(value: string, line: number, key: string): bigint {
  if (!UINT.test(value)) syntax(line, `${key} must be a non-negative integer`);
  return BigInt(value);
}

function parseTimestamp(value: string, line: number, key: string): number {
  if (!ISO_DATE.test(value)) syntax(line, `${key} must be an ISO 8601 UTC date`);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) syntax(line, `${key} is not a valid date`);
  return Math.floor(ms / 1000);
}

export function parseDiscountCouponPlan(source: string): DiscountCouponPlan {
  if (typeof source !== 'string') throw new CouponPlanError('PLAN_SYNTAX', 'plan must be a string');
  if (new TextEncoder().encode(source).byteLength > MAX_COUPON_PLAN_BYTES) {
    throw new CouponPlanError('PLAN_TOO_LARGE', `plan exceeds ${MAX_COUPON_PLAN_BYTES} bytes`);
  }

  const seenCodes = new Set<string>();
  const coupons: DiscountCouponRule[] = [];

  source.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const text = raw.replace(/#.*$/, '').trim();
    if (text.length === 0) return;
    if (coupons.length >= MAX_COUPONS) syntax(line, `plan exceeds ${MAX_COUPONS} coupons`);

    const arrow = text.indexOf('->');
    if (arrow <= 0 || text.indexOf('->', arrow + 2) !== -1) syntax(line, 'expected `coupon <CODE> <key=value>... -> <targets>`');
    const head = text.slice(0, arrow).trim().split(/\s+/);
    const targetText = text.slice(arrow + 2).trim();

    if (head[0] !== 'coupon' || head.length < 2) syntax(line, 'every rule must start with `coupon <CODE>`');
    const code = head[1];
    if (!CODE.test(code)) syntax(line, 'coupon code must be 3-32 uppercase letters, digits, `_` or `-`');
    if (seenCodes.has(code)) throw new CouponPlanError('DUPLICATE_COUPON', `coupon ${code} is defined twice`, line);
    seenCodes.add(code);

    const values = new Map<string, string>();
    for (const token of head.slice(2)) {
      const separator = token.indexOf('=');
      if (separator <= 0 || separator === token.length - 1) syntax(line, `expected key=value, got ${token.slice(0, 32)}`);
      const key = token.slice(0, separator);
      const value = token.slice(separator + 1);
      if (!RULE_KEYS.has(key)) syntax(line, `unknown key ${key.slice(0, 32)}`);
      if (values.has(key)) syntax(line, `duplicate key ${key}`);
      values.set(key, value);
    }

    const targets: string[] = [];
    for (const part of targetText.split(',')) {
      const target = part.trim();
      if (!TARGET.test(target)) syntax(line, 'fan-out targets must be lowercase ids');
      if (targets.includes(target)) syntax(line, `duplicate fan-out target ${target}`);
      targets.push(target);
    }
    if (targets.length === 0 || targets.length > MAX_FANOUT_TARGETS) {
      syntax(line, `fan-out needs 1-${MAX_FANOUT_TARGETS} targets`);
    }

    const hasPercent = values.has('percent');
    const hasFixed = values.has('fixed');
    if (hasPercent === hasFixed) syntax(line, 'set exactly one of percent or fixed');

    const rule: DiscountCouponRule = { code, fanout: targets };
    if (hasPercent) {
      const percent = Number(values.get('percent'));
      if (!Number.isInteger(percent) || percent < 1 || percent > 100) syntax(line, 'percent must be an integer from 1 to 100');
      rule.percent = percent;
    } else {
      const fixed = parseUint(values.get('fixed')!, line, 'fixed');
      if (fixed <= 0n) syntax(line, 'fixed must be greater than zero');
      rule.fixedMinor = fixed;
    }

    const currency = values.get('currency');
    if (currency !== undefined) {
      if (!CURRENCY.test(currency)) syntax(line, 'currency must be a 3-letter uppercase code');
      rule.currency = currency;
    } else if (hasFixed) {
      syntax(line, 'fixed coupons require currency');
    }

    if (values.has('min_subtotal')) rule.minSubtotalMinor = parseUint(values.get('min_subtotal')!, line, 'min_subtotal');
    if (values.has('max_discount')) {
      if (!hasPercent) syntax(line, 'max_discount only applies to percent coupons');
      const maxDiscount = parseUint(values.get('max_discount')!, line, 'max_discount');
      if (maxDiscount <= 0n) syntax(line, 'max_discount must be greater than zero');
      rule.maxDiscountMinor = maxDiscount;
    }
    if (values.has('max_redemptions')) {
      const max = Number(values.get('max_redemptions'));
      if (!Number.isSafeInteger(max) || max < 1) syntax(line, 'max_redemptions must be a positive integer');
      rule.maxRedemptions = max;
    }
    if (values.has('per_customer')) {
      const perCustomer = Number(values.get('per_customer'));
      if (!Number.isSafeInteger(perCustomer) || perCustomer < 1) syntax(line, 'per_customer must be a positive integer');
      rule.perCustomerLimit = perCustomer;
    }
    if (values.has('starts')) rule.startsAt = parseTimestamp(values.get('starts')!, line, 'starts');
    if (values.has('expires')) rule.expiresAt = parseTimestamp(values.get('expires')!, line, 'expires');
    if (rule.startsAt !== undefined && rule.expiresAt !== undefined && rule.expiresAt <= rule.startsAt) {
      syntax(line, 'expires must be after starts');
    }

    coupons.push(rule);
  });

  if (coupons.length === 0) throw new CouponPlanError('PLAN_SYNTAX', 'plan contains no coupons');
  return { coupons };
}

export function findCoupon(plan: DiscountCouponPlan, code: string): DiscountCouponRule | undefined {
  return plan.coupons.find((coupon) => coupon.code === code);
}
