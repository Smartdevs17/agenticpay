/**
 * Merchant dashboard metric with deterministic replay (#1751).
 *
 * Tracks and displays key merchant metrics (transaction volume, success rate,
 * average transaction value) with deterministic replay capability for audit
 * and debugging. Each metric snapshot is tagged with a replay token that lets
 * support reproduce the exact state the merchant saw.
 */

export const METRIC_TYPES = ['transaction_volume', 'success_rate', 'average_value', 'failed_transactions'] as const;
export type MetricType = (typeof METRIC_TYPES)[number];

export const TIME_RANGES = ['hour', 'day', 'week', 'month'] as const;
export type TimeRange = (typeof TIME_RANGES)[number];

export interface MerchantMetric {
  merchantId: string;
  metricType: MetricType;
  value: number;
  timeRange: TimeRange;
  timestamp: string;
  replayToken: string;
}

export interface MerchantDashboardMetricScreenModel {
  heading: string;
  merchantName: string;
  primaryMetric: {
    label: string;
    value: string;
    trend: 'up' | 'down' | 'stable';
    percentChange: number;
  };
  secondaryMetrics: Array<{
    label: string;
    value: string;
    icon: string;
  }>;
  timeRange: TimeRange;
  replayToken: string;
  refreshedAt: string;
}

export class MerchantDashboardMetricError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MerchantDashboardMetricError';
  }
}

function validateMerchantId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) {
    throw new MerchantDashboardMetricError('merchantId must be a non-empty string up to 128 characters');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) {
    throw new MerchantDashboardMetricError('merchantId contains invalid characters');
  }
  return value;
}

function validateMetricType(value: unknown): MetricType {
  if (typeof value !== 'string' || !METRIC_TYPES.includes(value as MetricType)) {
    throw new MerchantDashboardMetricError(`metricType must be one of: ${METRIC_TYPES.join(', ')}`);
  }
  return value as MetricType;
}

function validateTimeRange(value: unknown): TimeRange {
  if (typeof value !== 'string' || !TIME_RANGES.includes(value as TimeRange)) {
    throw new MerchantDashboardMetricError(`timeRange must be one of: ${TIME_RANGES.join(', ')}`);
  }
  return value as TimeRange;
}

function validateValue(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new MerchantDashboardMetricError('value must be a non-negative finite number');
  }
  return value;
}

function validateTimestamp(value: unknown): string {
  if (typeof value !== 'string') {
    throw new MerchantDashboardMetricError('timestamp must be a string');
  }
  const parsed = new Date(value);
  if (isNaN(parsed.getTime())) {
    throw new MerchantDashboardMetricError('timestamp must be a valid ISO 8601 date');
  }
  return value;
}

function validateReplayToken(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw new MerchantDashboardMetricError('replayToken must be a non-empty string up to 256 characters');
  }
  if (!/^[A-Za-z0-9+/=_-]+$/.test(value)) {
    throw new MerchantDashboardMetricError('replayToken contains invalid characters');
  }
  return value;
}

/**
 * Validate and normalize a merchant metric.
 * Deterministic replay tokens are base64-encoded SHA-256 hashes of:
 * merchantId + metricType + timestamp + nonce.
 */
export function validateMerchantMetric(input: unknown): MerchantMetric {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new MerchantDashboardMetricError('Merchant metric must be an object');
  }
  const data = input as Record<string, unknown>;
  
  return {
    merchantId: validateMerchantId(data.merchantId),
    metricType: validateMetricType(data.metricType),
    value: validateValue(data.value),
    timeRange: validateTimeRange(data.timeRange),
    timestamp: validateTimestamp(data.timestamp),
    replayToken: validateReplayToken(data.replayToken),
  };
}

function formatMetricValue(metricType: MetricType, value: number): string {
  switch (metricType) {
    case 'transaction_volume':
      return value.toLocaleString('en-US', { maximumFractionDigits: 0 });
    case 'success_rate':
      return `${(value * 100).toFixed(1)}%`;
    case 'average_value':
      return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case 'failed_transactions':
      return value.toLocaleString('en-US', { maximumFractionDigits: 0 });
    default:
      return value.toString();
  }
}

function getMetricLabel(metricType: MetricType): string {
  switch (metricType) {
    case 'transaction_volume':
      return 'Total Transactions';
    case 'success_rate':
      return 'Success Rate';
    case 'average_value':
      return 'Average Transaction Value';
    case 'failed_transactions':
      return 'Failed Transactions';
    default:
      return metricType;
  }
}

function calculateTrend(current: number, previous: number): { trend: 'up' | 'down' | 'stable'; percentChange: number } {
  if (previous === 0) return { trend: 'stable', percentChange: 0 };
  const change = ((current - previous) / previous) * 100;
  if (Math.abs(change) < 0.1) return { trend: 'stable', percentChange: 0 };
  return {
    trend: change > 0 ? 'up' : 'down',
    percentChange: Math.abs(change),
  };
}

/**
 * Create a display model for the merchant dashboard metric screen.
 * Requires the current metric and optionally a previous period metric for trend calculation.
 */
export function createMerchantDashboardMetricScreenModel(
  current: unknown,
  previous?: unknown,
  merchantName?: string
): MerchantDashboardMetricScreenModel {
  const metric = validateMerchantMetric(current);
  const previousMetric = previous ? validateMerchantMetric(previous) : null;
  
  if (previousMetric && previousMetric.merchantId !== metric.merchantId) {
    throw new MerchantDashboardMetricError('previous metric must be for the same merchant');
  }
  if (previousMetric && previousMetric.metricType !== metric.metricType) {
    throw new MerchantDashboardMetricError('previous metric must be of the same type');
  }

  const trend = previousMetric
    ? calculateTrend(metric.value, previousMetric.value)
    : { trend: 'stable' as const, percentChange: 0 };

  return {
    heading: 'Merchant Dashboard',
    merchantName: merchantName || metric.merchantId,
    primaryMetric: {
      label: getMetricLabel(metric.metricType),
      value: formatMetricValue(metric.metricType, metric.value),
      trend: trend.trend,
      percentChange: trend.percentChange,
    },
    secondaryMetrics: [
      { label: 'Time Range', value: metric.timeRange, icon: 'clock' },
      { label: 'Last Updated', value: new Date(metric.timestamp).toLocaleString(), icon: 'refresh' },
    ],
    timeRange: metric.timeRange,
    replayToken: metric.replayToken,
    refreshedAt: new Date().toISOString(),
  };
}

/**
 * Generate a deterministic replay token for a metric snapshot.
 * The token is a base64-encoded SHA-256 hash that uniquely identifies
 * this metric state for reproducible debugging.
 */
export async function generateReplayToken(
  merchantId: string,
  metricType: MetricType,
  timestamp: string,
  nonce: string
): Promise<string> {
  const payload = `${merchantId}:${metricType}:${timestamp}:${nonce}`;
  const encoder = new TextEncoder();
  const data = encoder.encode(payload);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hashHex = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  return Buffer.from(hashHex).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
