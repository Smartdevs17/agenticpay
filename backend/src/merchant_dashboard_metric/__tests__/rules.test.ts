import { describe, expect, it } from 'vitest';
import { CurrencyTotals, fromUnits, toUnits } from '../money.js';
import {
  fillRevenueMonths,
  isValidTimeZone,
  revenueWindow,
  summarizeProjects,
  toRecentActivity,
  type InvolvedProjectRow,
} from '../rules.js';

const row = (
  status: InvolvedProjectRow['status'],
  totalAmount: string,
  merchantIsFreelancer = true,
  currency = 'ETH',
): InvolvedProjectRow => ({ status, totalAmount, currency, merchantIsFreelancer });

describe('summarizeProjects', () => {
  // ETH and ERC20 stay separate totals; amounts in different currencies are never added.
  it('keeps the dashboard rules and splits money by currency', () => {
    const summary = summarizeProjects([
      row('completed', '100.00000000'),
      row('completed', '50.00000000'),
      row('active', '25.00000000'),
      row('active', '40.00000000', false),
      row('completed', '70.00000000', false),
      row('cancelled', '999.00000000'),
      row('completed', '10.00000000', true, 'ERC20'),
    ]);

    expect(summary).toEqual({
      projects: { active: 2, completed: 4 },
      totalEarnings: [
        { currency: 'ETH', amount: '150.00000000' },
        { currency: 'ERC20', amount: '10.00000000' },
      ],
      pendingPayments: [{ currency: 'ETH', amount: '25.00000000' }],
    });
  });

  it('counts draft and disputed projects as active', () => {
    const summary = summarizeProjects([row('draft', '1.00000000'), row('disputed', '2.00000000')]);
    expect(summary.projects).toEqual({ active: 2, completed: 0 });
    expect(summary.pendingPayments).toEqual([{ currency: 'ETH', amount: '3.00000000' }]);
  });

  it('returns empty money lists when nothing is owed to the merchant', () => {
    expect(summarizeProjects([row('active', '5.00000000', false)])).toEqual({
      projects: { active: 1, completed: 0 },
      totalEarnings: [],
      pendingPayments: [],
    });
    expect(summarizeProjects([])).toEqual({ projects: { active: 0, completed: 0 }, totalEarnings: [], pendingPayments: [] });
  });

  it('sums exactly, without float drift', () => {
    const summary = summarizeProjects([
      row('completed', '0.10000000', true, 'USDC'),
      row('completed', '0.20000000', true, 'USDC'),
      row('completed', '999999999999.99999999', true, 'XLM'),
      row('completed', '0.00000001', true, 'XLM'),
    ]);
    expect(summary.totalEarnings).toEqual([
      { currency: 'XLM', amount: '1000000000000.00000000' },
      { currency: 'USDC', amount: '0.30000000' },
    ]);
  });
});

describe('money', () => {
  it('round-trips amounts at eight decimal places', () => {
    expect(fromUnits(toUnits('12.5'))).toBe('12.50000000');
    expect(fromUnits(toUnits('-0.00000001'))).toBe('-0.00000001');
    expect(fromUnits(toUnits('7'))).toBe('7.00000000');
  });

  it('rejects malformed or over-precise amounts', () => {
    expect(() => toUnits('1.000000001')).toThrow(/decimal places/);
    expect(() => toUnits('1e5')).toThrow(/Not a decimal/);
    expect(() => toUnits('')).toThrow(/Not a decimal/);
  });

  it('orders totals by amount, then currency code', () => {
    const totals = new CurrencyTotals();
    totals.add('XLM', '5');
    totals.add('USDC', '5');
    totals.add('ETH', '9');
    expect(totals.toMoney().map((money) => money.currency)).toEqual(['ETH', 'USDC', 'XLM']);
  });
});

describe('toRecentActivity', () => {
  it('maps payment rows and normalizes amounts', () => {
    const createdAt = new Date('2026-12-01T09:30:00.000Z');
    expect(toRecentActivity([{ id: 'pay-1', amount: '12.5', currency: 'XLM', projectTitle: null, createdAt }])).toEqual([
      { paymentId: 'pay-1', projectTitle: null, currency: 'XLM', amount: '12.50000000', createdAt: '2026-12-01T09:30:00.000Z' },
    ]);
  });
});

describe('revenue months', () => {
  it('returns the last N months, current month included, oldest first', () => {
    const { months, since } = revenueWindow(new Date('2026-12-19T10:00:00Z'), 6, 'UTC');
    expect(months).toEqual(['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
    expect(since.toISOString()).toBe('2026-06-30T10:00:00.000Z');
  });

  it('crosses year boundaries', () => {
    expect(revenueWindow(new Date('2026-02-10T00:00:00Z'), 3, 'UTC').months).toEqual(['2025-12', '2026-01', '2026-02']);
  });

  it('uses the merchant timezone to decide the current month', () => {
    const now = new Date('2026-12-31T23:30:00Z');
    expect(revenueWindow(now, 1, 'UTC').months).toEqual(['2026-12']);
    expect(revenueWindow(now, 1, 'Asia/Tokyo').months).toEqual(['2027-01']);
  });

  it('accepts named timezones only', () => {
    expect(isValidTimeZone('Europe/Berlin')).toBe(true);
    expect(isValidTimeZone('Mars/Base')).toBe(false);
    expect(isValidTimeZone('+05:30')).toBe(false);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('America/Argentina/Buenos_Aires')).toBe(true);
    // Node accepts these, but Postgres reads IST as another zone and rejects AET.
    expect(isValidTimeZone('IST')).toBe(false);
    expect(isValidTimeZone('AET')).toBe(false);
  });
});

describe('fillRevenueMonths', () => {
  const months = ['2026-10', '2026-11', '2026-12'];

  it('fills every month with every currency seen, zero where nothing settled', () => {
    const series = fillRevenueMonths(
      [
        { month: '2026-10', currency: 'XLM', amount: '12.50000000' },
        { month: '2026-12', currency: 'USDC', amount: '7.00000000' },
      ],
      months,
    );

    expect(series).toEqual([
      { month: '2026-10', revenue: [{ currency: 'USDC', amount: '0.00000000' }, { currency: 'XLM', amount: '12.50000000' }] },
      { month: '2026-11', revenue: [{ currency: 'USDC', amount: '0.00000000' }, { currency: 'XLM', amount: '0.00000000' }] },
      { month: '2026-12', revenue: [{ currency: 'USDC', amount: '7.00000000' }, { currency: 'XLM', amount: '0.00000000' }] },
    ]);
  });

  it('drops totals and currencies from outside the window', () => {
    const series = fillRevenueMonths([{ month: '2026-09', currency: 'ETH', amount: '99.00000000' }], months);
    expect(series).toEqual(months.map((month) => ({ month, revenue: [] })));
  });

  it('returns empty revenue lists when there were no payments', () => {
    expect(fillRevenueMonths([], months)).toEqual(months.map((month) => ({ month, revenue: [] })));
  });
});
