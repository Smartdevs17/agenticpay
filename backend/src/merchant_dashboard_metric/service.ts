import {
  RECENT_ACTIVITY_LIMIT,
  type MerchantDashboardMetricRequest,
  type MerchantDashboardSummary,
  type MerchantRevenueSeries,
} from './contract.js';
import { err, ok, type Result, type ServiceError } from '../lib/result.js';
import type { MerchantDashboardRepository } from './repository.js';
import { fillRevenueMonths, isValidTimeZone, revenueWindow, summarizeProjects, toRecentActivity } from './rules.js';

export interface Principal {
  id: string;
  tenantId: string;
}

/** No user has the caller's id in the caller's tenant. */
export interface MerchantNotFound extends ServiceError {
  code: 'ERR_RESOURCE_NOT_FOUND';
  statusCode: 404;
}

export interface MerchantDashboardServiceDeps {
  repository: MerchantDashboardRepository;
  now?: () => Date;
  onInvalidTimeZone?: (timeZone: string) => void;
}

export async function runMerchantDashboardAction(
  request: MerchantDashboardMetricRequest,
  principal: Principal,
  deps: MerchantDashboardServiceDeps,
): Promise<Result<MerchantDashboardSummary | MerchantRevenueSeries, MerchantNotFound>> {
  const { repository } = deps;
  // Looking the user up by id and tenant together means a caller-supplied
  // tenant header can never reach another tenant's rows.
  const merchant = await repository.findMerchant(principal.id, principal.tenantId);
  if (!merchant) return err<MerchantNotFound>({ code: 'ERR_RESOURCE_NOT_FOUND', message: 'Merchant not found', statusCode: 404 });

  const wallet = merchant.walletAddress?.trim();
  if (!wallet) return ok({ status: 'wallet_not_linked' });

  if (request.action === 'getSummary') {
    const [projects, payments] = await Promise.all([
      repository.findInvolvedProjects(principal.tenantId, wallet),
      repository.findRecentCompletedPayments(principal.tenantId, wallet, RECENT_ACTIVITY_LIMIT),
    ]);
    return ok({ status: 'ready', ...summarizeProjects(projects), recentActivity: toRecentActivity(payments) });
  }

  let timeZone = merchant.timeZone;
  if (!isValidTimeZone(timeZone)) {
    deps.onInvalidTimeZone?.(timeZone);
    timeZone = 'UTC';
  }
  const { months, since } = revenueWindow((deps.now ?? (() => new Date()))(), request.months, timeZone);
  const totals = await repository.sumRevenueByMonth(principal.tenantId, wallet, since, timeZone);
  return ok({ status: 'ready', timeZone, months: fillRevenueMonths(totals, months) });
}
