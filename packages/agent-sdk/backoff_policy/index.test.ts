import { describe, expect, it } from 'vitest';
import {
  BackoffPolicyError,
  computeBackoffDelayMs,
  shouldRetry,
  validateBackoffPolicy,
  type BackoffPolicy,
} from './index';

const base: BackoffPolicy = {
  baseDelayMs: 1000,
  multiplier: 2,
  maxDelayMs: 5000,
  jitter: 'none',
  maxAttempts: 3,
};

describe('shared backoff policy', () => {
  it('doubles delay and caps at maxDelayMs', () => {
    expect(computeBackoffDelayMs(base, 0)).toBe(1000);
    expect(computeBackoffDelayMs(base, 1)).toBe(2000);
    expect(computeBackoffDelayMs(base, 10)).toBe(5000);
  });

  it('applies equal and full jitter deterministically', () => {
    expect(computeBackoffDelayMs({ ...base, jitter: 'equal' }, 0, 0)).toBe(500);
    expect(computeBackoffDelayMs({ ...base, jitter: 'equal' }, 0, 0.5)).toBe(750);
    expect(computeBackoffDelayMs({ ...base, jitter: 'full' }, 1, 0.25)).toBe(500);
  });

  it('reports retry eligibility from maxAttempts', () => {
    expect(shouldRetry(base, 0)).toBe(true);
    expect(shouldRetry(base, 2)).toBe(true);
    expect(shouldRetry(base, 3)).toBe(false);
  });

  it('fails closed on invalid policies and inputs', () => {
    expect(() => validateBackoffPolicy({ ...base, maxDelayMs: 1 })).toThrow(BackoffPolicyError);
    expect(() => validateBackoffPolicy({ ...base, jitter: 'random' })).toThrow(/jitter/);
    expect(() => validateBackoffPolicy({ ...base, maxAttempts: 0 })).toThrow(/maxAttempts/);
    expect(() => computeBackoffDelayMs(base, -1)).toThrow(/attemptsMade/);
    expect(() => computeBackoffDelayMs(base, 0, 1)).toThrow(/random/);
  });
});
