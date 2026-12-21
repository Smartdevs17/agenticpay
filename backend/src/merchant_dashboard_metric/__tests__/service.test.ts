import { describe, expect, it, vi } from 'vitest';
import { revenueSeriesSchema, summarySchema } from '../contract.js';
import { runMerchantDashboardAction } from '../service.js';
import { fakeRepository } from './fakes.js';

const principal = { id: 'user-1', tenantId: 'tenant-1' };
const now = () => new Date('2026-12-19T10:00:00Z');

async function runOk(...args: Parameters<typeof runMerchantDashboardAction>) {
  const result = await runMerchantDashboardAction(...args);
  if (!result.ok) throw new Error(`Expected ok, got ${result.error.code}`);
  return result.value;
}

describe('runMerchantDashboardAction', () => {
  it('returns a not-found error for a user that does not exist in the caller tenant', async () => {
    const repository = fakeRepository({ merchant: null });

    await expect(runMerchantDashboardAction({ action: 'getSummary' }, principal, { repository })).resolves.toEqual({
      ok: false,
      error: { code: 'ERR_RESOURCE_NOT_FOUND', message: 'Merchant not found', statusCode: 404 },
    });
    expect(repository.findMerchant).toHaveBeenCalledWith('user-1', 'tenant-1');
    expect(repository.findInvolvedProjects).not.toHaveBeenCalled();
  });

  it.each([null, '', '   '])('reports wallet_not_linked for wallet %j without querying metrics', async (walletAddress) => {
    const repository = fakeRepository({ merchant: { walletAddress, timeZone: 'UTC' } });

    for (const request of [{ action: 'getSummary' as const }, { action: 'getRevenueSeries' as const, months: 6 }]) {
      await expect(runMerchantDashboardAction(request, principal, { repository })).resolves.toEqual({
        ok: true,
        value: { status: 'wallet_not_linked' },
      });
    }
    expect(repository.findInvolvedProjects).not.toHaveBeenCalled();
    expect(repository.sumRevenueByMonth).not.toHaveBeenCalled();
  });

  it('builds the summary from projects and recent payments in the caller tenant', async () => {
    const repository = fakeRepository({
      projects: [{ status: 'completed', totalAmount: '5.00000000', currency: 'XLM', merchantIsFreelancer: true }],
      recentPayments: [
        { id: 'pay-1', amount: '5.00000000', currency: 'XLM', projectTitle: 'Logo', createdAt: new Date('2026-12-01T00:00:00Z') },
      ],
    });

    const summary = await runOk({ action: 'getSummary' }, principal, { repository });

    expect(summarySchema.parse(summary)).toEqual({
      status: 'ready',
      projects: { active: 0, completed: 1 },
      totalEarnings: [{ currency: 'XLM', amount: '5.00000000' }],
      pendingPayments: [],
      recentActivity: [
        { paymentId: 'pay-1', projectTitle: 'Logo', currency: 'XLM', amount: '5.00000000', createdAt: '2026-12-01T00:00:00.000Z' },
      ],
    });
    expect(repository.findInvolvedProjects).toHaveBeenCalledWith('tenant-1', '0xWallet');
    expect(repository.findRecentCompletedPayments).toHaveBeenCalledWith('tenant-1', '0xWallet', 5);
  });

  it('builds the revenue series in the merchant timezone', async () => {
    const repository = fakeRepository({
      merchant: { walletAddress: '0xWallet', timeZone: 'Asia/Tokyo' },
      revenueTotals: [{ month: '2026-12', currency: 'XLM', amount: '3.00000000' }],
    });

    const series = await runOk({ action: 'getRevenueSeries', months: 2 }, principal, { repository, now });

    expect(revenueSeriesSchema.parse(series)).toEqual({
      status: 'ready',
      timeZone: 'Asia/Tokyo',
      months: [
        { month: '2026-11', revenue: [{ currency: 'XLM', amount: '0.00000000' }] },
        { month: '2026-12', revenue: [{ currency: 'XLM', amount: '3.00000000' }] },
      ],
    });
    expect(repository.sumRevenueByMonth).toHaveBeenCalledWith(
      'tenant-1',
      '0xWallet',
      new Date('2026-10-31T10:00:00.000Z'),
      'Asia/Tokyo',
    );
  });

  it('falls back to UTC when the stored timezone is invalid', async () => {
    const repository = fakeRepository({ merchant: { walletAddress: '0xWallet', timeZone: 'Mars/Base' } });
    const onInvalidTimeZone = vi.fn();

    const series = await runOk({ action: 'getRevenueSeries', months: 1 }, principal, {
      repository,
      now,
      onInvalidTimeZone,
    });

    expect(series).toEqual({ status: 'ready', timeZone: 'UTC', months: [{ month: '2026-12', revenue: [] }] });
    expect(onInvalidTimeZone).toHaveBeenCalledWith('Mars/Base');
  });
});
