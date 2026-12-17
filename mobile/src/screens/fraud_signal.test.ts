import { describe, expect, it } from 'vitest';
import { createFraudSignalScreenModel, FraudSignalError } from './fraud_signal';

describe('createFraudSignalScreenModel', () => {
  const signal = {
    id: 'signal-1',
    transactionId: 'tx-1',
    category: 'velocity',
    severity: 'high',
    confidence: 0.876,
    observedAt: '2026-12-18T00:00:00.000Z',
  };

  it('creates a display-safe model with a severity-based action', () => {
    expect(createFraudSignalScreenModel(signal)).toMatchObject({
      heading: 'Potential fraud signal',
      transactionReference: 'tx-1',
      categoryLabel: 'Velocity',
      confidencePercent: 88,
      recommendedAction: 'review',
    });
  });

  it('rejects malformed, out-of-range, or unrecognized signals', () => {
    expect(() => createFraudSignalScreenModel(null)).toThrow(FraudSignalError);
    expect(() => createFraudSignalScreenModel({ ...signal, confidence: 1.1 })).toThrow(FraudSignalError);
    expect(() => createFraudSignalScreenModel({ ...signal, category: 'unknown' })).toThrow(FraudSignalError);
  });
});
