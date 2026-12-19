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

  it('renders a receipt-shaped signal the same way', () => {
    const receipt = {
      signalId: 'signal-1',
      transactionId: 'tx-1',
      category: 'velocity',
      severity: 'high',
      confidenceBps: 8_760,
      observedAt: Date.parse('2026-12-18T00:00:00.000Z') / 1000,
    };
    expect(createFraudSignalScreenModel(receipt)).toEqual(createFraudSignalScreenModel(signal));
  });

  it('attaches every field problem to the error', () => {
    try {
      createFraudSignalScreenModel({ ...signal, severity: 'extreme', confidence: -1 });
      throw new Error('expected a FraudSignalError');
    } catch (error) {
      expect(error).toBeInstanceOf(FraudSignalError);
      expect((error as FraudSignalError).message).toBe('Fraud signal contains invalid fields');
      expect((error as FraudSignalError).issues.map((i) => i.field)).toEqual(['severity', 'confidence']);
    }
  });
});
