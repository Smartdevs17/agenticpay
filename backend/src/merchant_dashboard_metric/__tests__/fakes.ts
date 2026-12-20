import { vi } from 'vitest';
import type { MerchantDashboardRepository, MerchantRecord } from '../repository.js';
import type { ActivityPaymentRow, InvolvedProjectRow, RevenueTotalRow } from '../rules.js';

export interface FakeData {
  merchant?: MerchantRecord | null;
  projects?: InvolvedProjectRow[];
  revenueTotals?: RevenueTotalRow[];
  recentPayments?: ActivityPaymentRow[];
}

export function fakeRepository(data: FakeData = {}) {
  return {
    findMerchant: vi.fn(async () =>
      data.merchant === undefined ? { walletAddress: '0xWallet', timeZone: 'UTC' } : data.merchant,
    ),
    findInvolvedProjects: vi.fn(async () => data.projects ?? []),
    sumRevenueByMonth: vi.fn(async () => data.revenueTotals ?? []),
    findRecentCompletedPayments: vi.fn(async () => data.recentPayments ?? []),
  } satisfies MerchantDashboardRepository;
}

export function fakeMetrics() {
  return { increment: vi.fn(), distribution: vi.fn() };
}

export function fakeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}
