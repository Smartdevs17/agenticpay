import { prisma } from '../lib/prisma.js';
import { createModuleLogger } from '../middleware/logger.js';
import metrics from '../observability/datadog.js';
import { createSqlRepository } from './repository.js';
import { createBodyErrorHandler, createMerchantDashboardMetricRouter } from './router.js';

export { MERCHANT_DASHBOARD_METRIC_PATH } from './contract.js';

const deps = {
  repository: createSqlRepository((strings, ...values) => prisma.$queryRaw(strings, ...values)),
  metrics,
  log: createModuleLogger('merchant-dashboard-metric'),
};

/** Mount at MERCHANT_DASHBOARD_METRIC_PATH, before the app's errorHandler. */
export const merchantDashboardMetricRoutes = [createMerchantDashboardMetricRouter(deps), createBodyErrorHandler(deps)];
