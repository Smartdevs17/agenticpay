import { describe, expect, it } from 'vitest';
import { CouponPlanError, findCoupon, parseDiscountCouponPlan } from './discount_coupon';

describe('discount coupon plan DSL', () => {
  it('parses percent and fixed coupons with fan-out targets', () => {
    const plan = parseDiscountCouponPlan(`
      # SAVE10 gives 10 percent off, capped at 2000 minor units
      coupon SAVE10 percent=10 min_subtotal=5000 max_discount=2000 currency=USD max_redemptions=100 per_customer=1 expires=2027-01-01T00:00:00Z -> orders, analytics
      coupon FLAT5 fixed=500 currency=USD -> orders
    `);

    expect(plan.coupons).toHaveLength(2);
    expect(plan.coupons[0]).toMatchObject({
      code: 'SAVE10',
      percent: 10,
      currency: 'USD',
      minSubtotalMinor: 5000n,
      maxDiscountMinor: 2000n,
      maxRedemptions: 100,
      perCustomerLimit: 1,
      fanout: ['orders', 'analytics'],
    });
    expect(plan.coupons[0].expiresAt).toBe(Date.parse('2027-01-01T00:00:00Z') / 1000);
    expect(plan.coupons[1]).toMatchObject({ code: 'FLAT5', fixedMinor: 500n, fanout: ['orders'] });
    expect(findCoupon(plan, 'FLAT5')?.fixedMinor).toBe(500n);
    expect(findCoupon(plan, 'NOPE')).toBeUndefined();
  });

  it('rejects malformed rules with the source line', () => {
    expect(() => parseDiscountCouponPlan('route network=stellar -> soroban')).toThrow(CouponPlanError);
    expect(() => parseDiscountCouponPlan('coupon SAVE10 percent=10 -> orders\nextra')).toThrow(/line 2/);
    expect(() => parseDiscountCouponPlan('coupon SAVE10 percent=10 ->')).toThrow(/fan-out targets/);
    expect(() => parseDiscountCouponPlan('coupon SAVE10 percent=0 -> orders')).toThrow(/percent/);
    expect(() => parseDiscountCouponPlan('coupon SAVE10 percent=10 fixed=5 -> orders')).toThrow(/exactly one/);
    expect(() => parseDiscountCouponPlan('coupon SAVE10 fixed=5 -> orders')).toThrow(/require currency/);
    expect(() => parseDiscountCouponPlan('coupon SAVE10 fixed=0 currency=USD -> orders')).toThrow(/greater than zero/);
    expect(() => parseDiscountCouponPlan('coupon SAVE10 percent=10 max_discount=10 currency=USD -> orders, orders')).toThrow(/duplicate fan-out/);
    expect(() => parseDiscountCouponPlan('coupon SAVE10 percent=10 currency=USD color=red -> orders')).toThrow(/unknown key/);
    expect(() => parseDiscountCouponPlan('coupon SAVE10 percent=10 currency=USD -> Orders')).toThrow(/lowercase/);
    expect(() => parseDiscountCouponPlan('coupon SAVE10 percent=10 currency=USD starts=2027-01-01T00:00:00Z expires=2027-01-01T00:00:00Z -> orders')).toThrow(/after starts/);
  });

  it('rejects duplicate coupons, empty plans and oversized plans', () => {
    expect(() => parseDiscountCouponPlan('')).toThrow(/no coupons/);
    expect(() => parseDiscountCouponPlan(
      'coupon SAVE10 percent=10 -> orders\ncoupon SAVE10 percent=5 -> orders',
    )).toThrow(/defined twice/);
    const many = Array.from({ length: 33 }, (_, i) => `coupon C${String(i).padStart(2, '0')} percent=10 -> orders`).join('\n');
    expect(() => parseDiscountCouponPlan(many)).toThrow(CouponPlanError);
    expect(() => parseDiscountCouponPlan(`${'#'.repeat(9000)}\ncoupon SAVE10 percent=10 -> orders`)).toThrow(/exceeds/);
  });
});
