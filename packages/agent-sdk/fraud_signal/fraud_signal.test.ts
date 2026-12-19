import { describe, expect, it, vi } from 'vitest';
import {
  FRAUD_SIGNAL_CATEGORIES,
  FRAUD_SIGNAL_SEVERITIES,
  MAX_FRAUD_SIGNAL_ID_LENGTH,
  normaliseFraudSignal,
  recommendedAction,
  type FraudSignalIssue,
} from './index';

const riskServiceShape = {
  id: 'signal-1',
  transactionId: 'tx-1',
  category: 'velocity',
  severity: 'high',
  confidence: 0.875,
  observedAt: '2026-12-18T00:00:00Z',
};

const receiptShape = {
  signalId: 'signal-1',
  transactionId: 'tx-1',
  category: 'velocity',
  severity: 'high',
  confidenceBps: 8_750,
  observedAt: Date.parse('2026-12-18T00:00:00Z') / 1000,
  issuer: 'risk-service',
};

function issues(input: unknown): FraudSignalIssue[] {
  const result = normaliseFraudSignal(input);
  if (result.ok) throw new Error('expected the signal to be rejected');
  return result.issues;
}

describe('normaliseFraudSignal (#1787)', () => {
  it('gives the same record for the risk-service and receipt shapes', () => {
    const a = normaliseFraudSignal(riskServiceShape);
    const b = normaliseFraudSignal(receiptShape);
    expect(a).toEqual(b);
    expect(a).toEqual({
      ok: true,
      signal: {
        id: 'signal-1',
        transactionId: 'tx-1',
        category: 'velocity',
        severity: 'high',
        confidenceBps: 8_750,
        observedAt: '2026-12-18T00:00:00.000Z',
        recommendedAction: 'review',
      },
    });
  });

  it('maps every severity to one action', () => {
    expect(FRAUD_SIGNAL_SEVERITIES.map(recommendedAction)).toEqual(['monitor', 'monitor', 'review', 'block']);
  });

  it('accepts every known category and the confidence bounds', () => {
    for (const category of FRAUD_SIGNAL_CATEGORIES) {
      expect(normaliseFraudSignal({ ...riskServiceShape, category }).ok).toBe(true);
    }
    expect(normaliseFraudSignal({ ...riskServiceShape, confidence: 0 }).ok).toBe(true);
    expect(normaliseFraudSignal({ ...riskServiceShape, confidence: 1 }).ok).toBe(true);
  });

  it('reports every problem at once instead of stopping at the first', () => {
    const found = issues({ id: '', category: 'weather', severity: 'extreme', confidence: 2, observedAt: 'soon' });
    expect(found.map((i) => [i.field, i.code])).toEqual([
      ['id', 'missing'],
      ['transactionId', 'missing'],
      ['category', 'unknown_value'],
      ['severity', 'unknown_value'],
      ['confidence', 'out_of_range'],
      ['observedAt', 'invalid_time'],
    ]);
  });

  it('rejects non-objects', () => {
    for (const bad of [null, undefined, 'signal', 42, []]) {
      expect(issues(bad)).toEqual([
        { field: 'signal', code: 'not_an_object', message: 'fraud signal must be an object' },
      ]);
    }
  });

  it('rejects ids over the length limit', () => {
    const found = issues({ ...riskServiceShape, id: 'x'.repeat(MAX_FRAUD_SIGNAL_ID_LENGTH + 1) });
    expect(found).toMatchObject([{ field: 'id', code: 'too_long' }]);
    expect(normaliseFraudSignal({ ...riskServiceShape, id: 'x'.repeat(MAX_FRAUD_SIGNAL_ID_LENGTH) }).ok).toBe(true);
  });

  it('refuses aliases that disagree', () => {
    expect(issues({ ...riskServiceShape, signalId: 'signal-2' })).toMatchObject([
      { field: 'id', code: 'conflicting' },
    ]);
    expect(issues({ ...riskServiceShape, confidenceBps: 1_000 })).toMatchObject([
      { field: 'confidence', code: 'conflicting' },
    ]);
    // Agreeing aliases are fine.
    expect(normaliseFraudSignal({ ...riskServiceShape, signalId: 'signal-1', confidenceBps: 8_750 }).ok).toBe(true);
  });

  it('rejects fractional basis points and non-positive unix seconds', () => {
    expect(issues({ ...receiptShape, confidenceBps: 87.5 })).toMatchObject([
      { field: 'confidence', code: 'out_of_range' },
    ]);
    expect(issues({ ...receiptShape, observedAt: 0 })).toMatchObject([
      { field: 'observedAt', code: 'invalid_time' },
    ]);
    expect(issues({ ...receiptShape, observedAt: 1.5 })).toMatchObject([
      { field: 'observedAt', code: 'invalid_time' },
    ]);
  });

  it('tells the observer about outcomes without passing ids', () => {
    const observer = { onNormalised: vi.fn(), onRejected: vi.fn() };
    normaliseFraudSignal({ ...riskServiceShape, severity: 'critical' }, observer);
    normaliseFraudSignal({ ...riskServiceShape, category: 'weather' }, observer);
    expect(observer.onNormalised).toHaveBeenCalledWith({ category: 'velocity', severity: 'critical', action: 'block' });
    expect(observer.onRejected).toHaveBeenCalledWith({ codes: ['unknown_value'], fields: ['category'] });
    expect(JSON.stringify([...observer.onNormalised.mock.calls, ...observer.onRejected.mock.calls])).not.toContain(
      'signal-1',
    );
  });
});
