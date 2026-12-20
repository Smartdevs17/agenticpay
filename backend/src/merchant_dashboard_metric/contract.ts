import { z } from 'zod';

// Shared by the edge worker and the backend router. Keep this file free of
// runtime imports other than zod so both can load it.

export const MERCHANT_DASHBOARD_METRIC_PATH = '/api/v1/merchant-dashboard-metric';
export const MAX_REQUEST_BYTES = 8 * 1024;
export const DEFAULT_REVENUE_MONTHS = 6;
export const MAX_REVENUE_MONTHS = 24;
export const RECENT_ACTIVITY_LIMIT = 5;

/** A numeric(20, 8) column rendered as text, e.g. "1234.50000000". */
export const decimalAmountSchema = z.string().regex(/^-?\d+\.\d{8}$/);

export const moneySchema = z.object({
  currency: z.string().min(1),
  amount: decimalAmountSchema,
});

export const getSummaryRequestSchema = z.object({ action: z.literal('getSummary') }).strict();

export const getRevenueSeriesRequestSchema = z
  .object({
    action: z.literal('getRevenueSeries'),
    months: z.number().int().min(1).max(MAX_REVENUE_MONTHS).default(DEFAULT_REVENUE_MONTHS),
  })
  .strict();

export const merchantDashboardMetricRequestSchema = z.discriminatedUnion('action', [
  getSummaryRequestSchema,
  getRevenueSeriesRequestSchema,
]);

const walletNotLinkedSchema = z.object({ status: z.literal('wallet_not_linked') });

export const recentActivitySchema = z.object({
  paymentId: z.string(),
  projectTitle: z.string().nullable(),
  currency: z.string(),
  amount: decimalAmountSchema,
  createdAt: z.string().datetime(),
});

export const summarySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    projects: z.object({
      active: z.number().int().nonnegative(),
      completed: z.number().int().nonnegative(),
    }),
    totalEarnings: z.array(moneySchema),
    pendingPayments: z.array(moneySchema),
    recentActivity: z.array(recentActivitySchema).max(RECENT_ACTIVITY_LIMIT),
  }),
  walletNotLinkedSchema,
]);

export const revenueSeriesSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    timeZone: z.string(),
    months: z.array(
      z.object({
        month: z.string().regex(/^\d{4}-\d{2}$/),
        revenue: z.array(moneySchema),
      }),
    ),
  }),
  walletNotLinkedSchema,
]);

export type Money = z.infer<typeof moneySchema>;
export type RecentActivity = z.infer<typeof recentActivitySchema>;
export type MerchantDashboardMetricRequest = z.infer<typeof merchantDashboardMetricRequestSchema>;
/** What a client sends; `months` may be omitted. */
export type MerchantDashboardMetricRequestInput = z.input<typeof merchantDashboardMetricRequestSchema>;
export type MerchantDashboardMetricAction = MerchantDashboardMetricRequest['action'];
export type MerchantDashboardSummary = z.infer<typeof summarySchema>;
export type MerchantRevenueSeries = z.infer<typeof revenueSeriesSchema>;

export interface MerchantDashboardMetricResults {
  getSummary: MerchantDashboardSummary;
  getRevenueSeries: MerchantRevenueSeries;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export function describeIssues(error: z.ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
}
