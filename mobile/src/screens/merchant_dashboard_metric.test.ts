import { describe, expect, it } from 'vitest';
import {
  createMerchantDashboardMetricScreenModel,
  generateReplayToken,
  validateMerchantMetric,
  MerchantDashboardMetricError,
  type MerchantMetric,
} from './merchant_dashboard_metric';

describe('validateMerchantMetric', () => {
  const validMetric: MerchantMetric = {
    merchantId: 'merchant-123',
    metricType: 'transaction_volume',
    value: 1250,
    timeRange: 'day',
    timestamp: '2026-12-20T10:00:00.000Z',
    replayToken: 'abc123def456',
  };

  it('validates a well-formed merchant metric', () => {
    expect(validateMerchantMetric(validMetric)).toEqual(validMetric);
  });

  it('rejects non-object inputs', () => {
    expect(() => validateMerchantMetric(null)).toThrow(MerchantDashboardMetricError);
    expect(() => validateMerchantMetric([])).toThrow(MerchantDashboardMetricError);
    expect(() => validateMerchantMetric('string')).toThrow(MerchantDashboardMetricError);
  });

  it('rejects invalid merchantId', () => {
    expect(() => validateMerchantMetric({ ...validMetric, merchantId: '' })).toThrow('merchantId must be');
    expect(() => validateMerchantMetric({ ...validMetric, merchantId: 'invalid@merchant' })).toThrow('invalid characters');
  });

  it('rejects invalid metricType', () => {
    expect(() => validateMerchantMetric({ ...validMetric, metricType: 'unknown' })).toThrow('metricType must be one of');
  });

  it('rejects negative or non-finite values', () => {
    expect(() => validateMerchantMetric({ ...validMetric, value: -10 })).toThrow('non-negative');
    expect(() => validateMerchantMetric({ ...validMetric, value: NaN })).toThrow('finite');
    expect(() => validateMerchantMetric({ ...validMetric, value: Infinity })).toThrow('finite');
  });

  it('rejects invalid timeRange', () => {
    expect(() => validateMerchantMetric({ ...validMetric, timeRange: 'invalid' })).toThrow('timeRange must be one of');
  });

  it('rejects invalid timestamp', () => {
    expect(() => validateMerchantMetric({ ...validMetric, timestamp: 'not-a-date' })).toThrow('valid ISO 8601');
  });

  it('rejects invalid replayToken', () => {
    expect(() => validateMerchantMetric({ ...validMetric, replayToken: '' })).toThrow('replayToken must be');
    expect(() => validateMerchantMetric({ ...validMetric, replayToken: 'invalid token!' })).toThrow('invalid characters');
  });
});

describe('createMerchantDashboardMetricScreenModel', () => {
  const currentMetric: MerchantMetric = {
    merchantId: 'merchant-123',
    metricType: 'success_rate',
    value: 0.956,
    timeRange: 'day',
    timestamp: '2026-12-20T10:00:00.000Z',
    replayToken: 'abc123',
  };

  const previousMetric: MerchantMetric = {
    ...currentMetric,
    value: 0.941,
    timestamp: '2026-12-19T10:00:00.000Z',
    replayToken: 'def456',
  };

  it('creates a screen model with formatted metric values', () => {
    const model = createMerchantDashboardMetricScreenModel(currentMetric);
    expect(model.primaryMetric.label).toBe('Success Rate');
    expect(model.primaryMetric.value).toBe('95.6%');
    expect(model.merchantName).toBe('merchant-123');
  });

  it('calculates upward trend when current > previous', () => {
    const model = createMerchantDashboardMetricScreenModel(currentMetric, previousMetric);
    expect(model.primaryMetric.trend).toBe('up');
    expect(model.primaryMetric.percentChange).toBeGreaterThan(0);
  });

  it('calculates downward trend when current < previous', () => {
    const model = createMerchantDashboardMetricScreenModel(
      { ...currentMetric, value: 0.900 },
      previousMetric
    );
    expect(model.primaryMetric.trend).toBe('down');
  });

  it('shows stable trend for negligible changes', () => {
    const model = createMerchantDashboardMetricScreenModel(
      currentMetric,
      { ...previousMetric, value: 0.9559 }
    );
    expect(model.primaryMetric.trend).toBe('stable');
    expect(model.primaryMetric.percentChange).toBe(0);
  });

  it('formats transaction_volume as integer', () => {
    const model = createMerchantDashboardMetricScreenModel({
      ...currentMetric,
      metricType: 'transaction_volume',
      value: 1250.75,
    });
    expect(model.primaryMetric.value).toBe('1,251');
  });

  it('formats average_value as currency', () => {
    const model = createMerchantDashboardMetricScreenModel({
      ...currentMetric,
      metricType: 'average_value',
      value: 45.6,
    });
    expect(model.primaryMetric.value).toBe('$45.60');
  });

  it('includes replay token and time range', () => {
    const model = createMerchantDashboardMetricScreenModel(currentMetric);
    expect(model.replayToken).toBe('abc123');
    expect(model.timeRange).toBe('day');
  });

  it('rejects mismatched merchantId in previous metric', () => {
    expect(() =>
      createMerchantDashboardMetricScreenModel(currentMetric, {
        ...previousMetric,
        merchantId: 'different-merchant',
      })
    ).toThrow('same merchant');
  });

  it('rejects mismatched metricType in previous metric', () => {
    expect(() =>
      createMerchantDashboardMetricScreenModel(currentMetric, {
        ...previousMetric,
        metricType: 'transaction_volume',
      })
    ).toThrow('same type');
  });

  it('uses provided merchantName when given', () => {
    const model = createMerchantDashboardMetricScreenModel(currentMetric, undefined, 'Acme Corp');
    expect(model.merchantName).toBe('Acme Corp');
  });
});

describe('generateReplayToken', () => {
  it('generates a deterministic base64 token', async () => {
    const token1 = await generateReplayToken('merchant-1', 'success_rate', '2026-12-20T10:00:00Z', 'nonce-1');
    const token2 = await generateReplayToken('merchant-1', 'success_rate', '2026-12-20T10:00:00Z', 'nonce-1');
    expect(token1).toBe(token2);
    expect(token1).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('generates different tokens for different inputs', async () => {
    const token1 = await generateReplayToken('merchant-1', 'success_rate', '2026-12-20T10:00:00Z', 'nonce-1');
    const token2 = await generateReplayToken('merchant-2', 'success_rate', '2026-12-20T10:00:00Z', 'nonce-1');
    const token3 = await generateReplayToken('merchant-1', 'transaction_volume', '2026-12-20T10:00:00Z', 'nonce-1');
    expect(token1).not.toBe(token2);
    expect(token1).not.toBe(token3);
  });
});
