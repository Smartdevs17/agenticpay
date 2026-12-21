import { describe, expect, it, vi } from 'vitest';
import { parseDiscountCouponPlan, type DiscountCouponRule } from '../../plan-dsl/discount_coupon';
import {
  CouponError,
  CouponLedger,
  calculateCouponDiscount,
  createCouponAppliedEvent,
  fanOutCouponEvent,
  type CouponWebhookTarget,
} from './index';

const NOW = 1_800_000_000;

function rule(overrides: Partial<DiscountCouponRule> = {}): DiscountCouponRule {
  return {
    code: 'SAVE10',
    percent: 10,
    currency: 'USD',
    minSubtotalMinor: 5000n,
    maxDiscountMinor: 2000n,
    maxRedemptions: 2,
    perCustomerLimit: 1,
    expiresAt: NOW + 3600,
    fanout: ['orders', 'analytics'],
    ...overrides,
  };
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    couponCode: 'SAVE10',
    orderId: 'order_1',
    customerId: 'cust_1',
    currency: 'USD',
    subtotalMinor: '10000',
    nowSeconds: NOW,
    ...overrides,
  };
}

describe('discount coupon redemption', () => {
  it('applies percent and fixed discounts with caps in minor units', () => {
    expect(calculateCouponDiscount(rule(), 10_000n)).toBe(1_000n);
    expect(calculateCouponDiscount(rule(), 50_000n)).toBe(2_000n);
    expect(calculateCouponDiscount(rule({ percent: undefined, maxDiscountMinor: undefined, fixedMinor: 750n }), 10_000n)).toBe(750n);
    expect(calculateCouponDiscount(rule({ percent: undefined, maxDiscountMinor: undefined, fixedMinor: 20_000n }), 10_000n)).toBe(10_000n);
  });

  it('redeems once per order and is idempotent on replay', () => {
    const ledger = new CouponLedger();
    const first = ledger.redeem(rule(), input());
    expect(first).toMatchObject({ discountMinor: 1000n, totalMinor: 9000n });

    const replay = ledger.redeem(rule(), input({ nowSeconds: NOW + 5 }));
    expect(replay).toEqual(first);
    expect(ledger.totalRedemptions('SAVE10')).toBe(1);
    expect(() => ledger.redeem(rule(), input({ subtotalMinor: '12000' }))).toThrow(CouponError);
  });

  it('enforces validity window, minimum, currency and usage limits', () => {
    const ledger = new CouponLedger();
    expect(() => ledger.redeem(rule({ startsAt: NOW + 10 }), input())).toThrow(/not active/);
    expect(() => ledger.redeem(rule({ expiresAt: NOW }), input())).toThrow(/expired/);
    expect(() => ledger.redeem(rule(), input({ subtotalMinor: '4999' }))).toThrow(/below/);
    expect(() => ledger.redeem(rule(), input({ currency: 'EUR' }))).toThrow(/applies to USD/);

    ledger.redeem(rule({ perCustomerLimit: 1 }), input({ orderId: 'order_1' }));
    expect(() => ledger.redeem(rule({ perCustomerLimit: 1 }), input({ orderId: 'order_2' }))).toThrow(/limit for coupon/);
    ledger.redeem(rule({ perCustomerLimit: 5 }), input({ orderId: 'order_3', customerId: 'cust_2' }));
    expect(ledger.totalRedemptions('SAVE10')).toBe(2);
    expect(() => ledger.redeem(rule({ perCustomerLimit: 5 }), input({ orderId: 'order_4', customerId: 'cust_3' }))).toThrow(/redemption limit/);
  });

  it('accepts plans parsed by the plan DSL', () => {
    const plan = parseDiscountCouponPlan('coupon SAVE10 percent=10 min_subtotal=5000 max_discount=2000 currency=USD -> orders');
    const ledger = new CouponLedger();
    const application = ledger.redeem(plan.coupons[0], input({ orderId: 'order_9' }));
    expect(application.discountMinor).toBe(1000n);
  });
});

describe('discount coupon webhook fan-out', () => {
  const targets: CouponWebhookTarget[] = [
    { id: 'orders', url: 'https://hooks.example.test/orders', secret: 'a'.repeat(40) },
    { id: 'analytics', url: 'https://hooks.example.test/analytics', secret: 'b'.repeat(40) },
  ];

  function event() {
    const ledger = new CouponLedger();
    const application = ledger.redeem(rule(), input());
    return createCouponAppliedEvent(application, NOW);
  }

  it('signs and delivers to every target in parallel', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: init?.headers as Record<string, string>,
        body: String(init?.body),
      });
      return new Response('ok', { status: 200 });
    })
    const logs: string[] = [];
    const result = await fanOutCouponEvent(event(), targets, {
      fetch: fetchMock as unknown as typeof fetch,
      log: (line) => logs.push(line),
    });

    expect(result).toMatchObject({ delivered: 2, duplicates: 0, failed: 0 });
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.headers['x-coupon-event']).toBe('discount_coupon.applied');
      expect(call.headers['x-coupon-delivery']).toMatch(/^cev_SAVE10_order_1:(orders|analytics)$/);
      expect(call.headers['x-coupon-signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
      const payload = JSON.parse(call.body);
      expect(payload).toMatchObject({ couponCode: 'SAVE10', discountMinor: '1000', totalMinor: '9000' });
    }
    expect(JSON.parse(logs[0])).toMatchObject({ event: 'discount_coupon.fanout', delivered: 2, failed: 0 });
  });

  it('isolates a failing target, retries 5xx and does not retry 4xx', async () => {
    const attempts = new Map<string, number>();
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const key = String(url);
      attempts.set(key, (attempts.get(key) ?? 0) + 1);
      if (key.endsWith('/orders')) return new Response('nope', { status: 400 });
      if ((attempts.get(key) ?? 0) === 1) return new Response('busy', { status: 503 });
      return new Response('ok', { status: 202 });
    });
    const sleep = vi.fn(async () => {});

    const result = await fanOutCouponEvent(event(), targets, {
      fetch: fetchMock as unknown as typeof fetch,
      sleep,
      log: () => {},
    });

    expect(result.delivered).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.deliveries.find((d) => d.targetId === 'orders')).toMatchObject({ status: 'failed', attempts: 1, statusCode: 400 });
    expect(result.deliveries.find((d) => d.targetId === 'analytics')).toMatchObject({ status: 'delivered', attempts: 2, statusCode: 202 });
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('skips a delivery already recorded in the delivery log', async () => {
    const seen = new Set<string>();
    const deliveryLog = {
      seen: (id: string) => seen.has(id),
      markDelivered: (id: string) => {
        seen.add(id);
      },
    };
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
    const deps = { fetch: fetchMock as unknown as typeof fetch, deliveryLog, log: () => {} };

    const first = await fanOutCouponEvent(event(), targets, deps);
    const second = await fanOutCouponEvent(event(), targets, deps);
    expect(first).toMatchObject({ delivered: 2, duplicates: 0 });
    expect(second).toMatchObject({ delivered: 0, duplicates: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects unsafe targets before sending anything', async () => {
    const fetchMock = vi.fn();
    await expect(fanOutCouponEvent(event(), [{ ...targets[0], url: 'http://insecure.test/hook' }], {
      fetch: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow(/https/);
    await expect(fanOutCouponEvent(event(), [{ ...targets[0], secret: 'short' }], {
      fetch: fetchMock as unknown as typeof fetch,
    })).rejects.toThrow(/at least 32/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
