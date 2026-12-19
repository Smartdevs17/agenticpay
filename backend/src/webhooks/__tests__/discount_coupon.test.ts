import { describe, expect, it } from 'vitest';
import { evaluateCoupon, validateCouponDefinition } from '../../lib/discount_coupon/index.js';
import {
  DiscountCouponWebhookReceiver,
  parseDiscountCouponSecrets,
  signDiscountCouponPayload,
  verifyDiscountCouponSignature,
} from '../discount_coupon.js';

const SECRET = 'd'.repeat(40);
const NOW = 1_800_000_000_000;
const NOW_SECONDS = Math.floor(NOW / 1000);

const coupons = [
  { code: 'SAVE10', kind: 'percent' as const, percent: 10, currency: 'USD', minSubtotalMinor: 5000n, maxDiscountMinor: 2000n, maxRedemptions: 1, expiresAt: NOW_SECONDS + 3600 },
  { code: 'FLAT5', kind: 'fixed' as const, fixedMinor: 500n, currency: 'USD' },
];

let nextId = 1;
function delivery(type: string, data: Record<string, unknown>, options: { secret?: string; id?: string; timestamp?: number } = {}) {
  const payload = JSON.stringify({ id: options.id ?? `evt_${nextId++}`, type, data });
  const signature = signDiscountCouponPayload(options.secret ?? SECRET, payload, options.timestamp ?? NOW_SECONDS);
  return { payload, signature };
}

function setup() {
  const lines: string[] = [];
  const receiver = new DiscountCouponWebhookReceiver({
    secrets: [SECRET],
    coupons,
    now: () => NOW,
    log: (line) => lines.push(line),
  });
  return { receiver, lines };
}

describe('discount coupon core', () => {
  it('validates definitions and computes capped discounts', () => {
    const definition = validateCouponDefinition(coupons[0]);
    const ok = evaluateCoupon(definition, { subtotalMinor: '50000', currency: 'USD', nowSeconds: NOW_SECONDS });
    expect(ok).toEqual({ ok: true, discountMinor: 2000n, totalMinor: 48000n });
    expect(evaluateCoupon(definition, { subtotalMinor: '4000', currency: 'USD', nowSeconds: NOW_SECONDS }))
      .toMatchObject({ ok: false, code: 'BELOW_MINIMUM' });
    expect(evaluateCoupon(definition, { subtotalMinor: '6000', currency: 'USD', nowSeconds: NOW_SECONDS + 3600 }))
      .toMatchObject({ ok: false, code: 'EXPIRED' });
    expect(() => validateCouponDefinition({ code: 'bad', kind: 'percent', percent: 10 })).toThrow(/code/);
    expect(() => validateCouponDefinition({ code: 'FLAT5', kind: 'fixed', fixedMinor: 5n })).toThrow(/currency/);
  });
});

describe('discount coupon webhook receiver', () => {
  it('applies a signed redemption once and replays duplicates', () => {
    const { receiver, lines } = setup();
    const body = delivery('coupon.redeemed', {
      redemptionId: 'red_1',
      code: 'SAVE10',
      orderId: 'order_1',
      customerId: 'cust_1',
      currency: 'USD',
      subtotalMinor: '10000',
    }, { id: 'evt_1' });

    const first = receiver.handle(body.payload, body.signature);
    expect(first).toEqual({ status: 200, body: { data: { redemptionId: 'red_1', discountMinor: '1000', totalMinor: '9000' } } });
    expect(receiver.getRedemption('red_1')).toMatchObject({ code: 'SAVE10', status: 'active', discountMinor: '1000' });

    const replay = receiver.handle(body.payload, body.signature);
    expect(replay).toMatchObject({ status: 200, duplicate: true });
    expect(receiver.metrics.duplicates).toBe(1);
    expect(receiver.metrics.applied['coupon.redeemed']).toBe(1);
    expect(lines.some((line) => line.includes('discount_coupon.applied'))).toBe(true);
  });

  it('enforces usage limits, voids and idempotent redemption ids', () => {
    const { receiver } = setup();
    const redeem = (id: string, redemptionId: string) => receiver.handle(...Object.values(delivery('coupon.redeemed', {
      redemptionId,
      code: 'SAVE10',
      orderId: `order_${id}`,
      customerId: 'cust_1',
      currency: 'USD',
      subtotalMinor: '10000',
    })) as [string, string]);

    expect(redeem('1', 'red_1').status).toBe(200);
    // Same redemption id with same inputs is idempotent, not a second use.
    expect(redeem('1', 'red_1')).toMatchObject({ status: 200, duplicate: true });
    expect(redeem('2', 'red_2')).toMatchObject({ status: 409, body: { error: { code: 'USAGE_LIMIT_REACHED' } } });

    const voided = delivery('coupon.voided', { redemptionId: 'red_1', reason: 'fraud' });
    expect(receiver.handle(voided.payload, voided.signature)).toEqual({ status: 200, body: { data: { redemptionId: 'red_1', status: 'voided' } } });
    expect(redeem('3', 'red_3').status).toBe(200);
  });

  it('rejects bad signatures, unknown coupons and invalid payloads', () => {
    const { receiver } = setup();
    const bad = delivery('coupon.redeemed', { redemptionId: 'red_x' }, { secret: 'x'.repeat(40) });
    expect(receiver.handle(bad.payload, bad.signature).status).toBe(401);
    const stale = delivery('coupon.redeemed', { redemptionId: 'red_x' }, { timestamp: NOW_SECONDS - 1000 });
    expect(receiver.handle(stale.payload, stale.signature).status).toBe(401);

    const unknown = delivery('coupon.redeemed', {
      redemptionId: 'red_4', code: 'NOPE', orderId: 'order_4', customerId: 'cust_4', currency: 'USD', subtotalMinor: '10000',
    });
    expect(receiver.handle(unknown.payload, unknown.signature)).toMatchObject({ status: 404, body: { error: { code: 'COUPON_NOT_FOUND' } } });

    const malformed = delivery('coupon.redeemed', { redemptionId: 'red_5', code: 'SAVE10' });
    expect(receiver.handle(malformed.payload, malformed.signature)).toMatchObject({ status: 422, body: { error: { code: 'INVALID_EVENT' } } });

    const unconfigured = new DiscountCouponWebhookReceiver({ secrets: [], coupons, now: () => NOW, log: () => {} });
    const valid = delivery('coupon.voided', { redemptionId: 'red_1' });
    expect(unconfigured.handle(valid.payload, valid.signature).status).toBe(503);
    expect(parseDiscountCouponSecrets('short')).toEqual([]);
    expect(verifyDiscountCouponSignature(valid.signature, valid.payload, [SECRET], NOW_SECONDS).ok).toBe(true);
  });
});
