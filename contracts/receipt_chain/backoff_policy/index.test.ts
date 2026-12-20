import { describe, expect, it } from 'vitest';
import {
  computeSelfServeBackoffMs,
  DEFAULT_SELF_SERVE_BACKOFF_POLICY,
  evaluateSelfServeRetry,
  SelfServeBackoffError,
  validateSelfServeBackoffPolicy,
} from './index';

describe('contracts/receipt_chain/backoff_policy — self-serve flows (#1745)', () => {
  it('computes bounded exponential delays with deterministic none, equal, and full jitter', () => {
    const policy = validateSelfServeBackoffPolicy({
      ...DEFAULT_SELF_SERVE_BACKOFF_POLICY,
      baseDelayMs: 1000,
      multiplier: 2,
      maxDelayMs: 5000,
      jitter: 'none',
    });

    expect(computeSelfServeBackoffMs(policy, 0)).toBe(1000);
    expect(computeSelfServeBackoffMs(policy, 1)).toBe(2000);
    expect(computeSelfServeBackoffMs(policy, 2)).toBe(4000);
    expect(computeSelfServeBackoffMs(policy, 3)).toBe(5000);

    expect(computeSelfServeBackoffMs({ ...policy, jitter: 'equal' }, 0, 0.5)).toBe(750);
    expect(computeSelfServeBackoffMs({ ...policy, jitter: 'full' }, 1, 0.25)).toBe(500);
  });

  it('stops fast on non-retryable errors, caps Retry-After, and enforces maxTotalWaitMs', () => {
    const policy = validateSelfServeBackoffPolicy({
      ...DEFAULT_SELF_SERVE_BACKOFF_POLICY,
      baseDelayMs: 1000,
      maxDelayMs: 4000,
      maxAttempts: 4,
      maxTotalWaitMs: 5000,
      jitter: 'none',
    });

    const nonRetryable = evaluateSelfServeRetry({
      policy,
      attemptsFailed: 1,
      totalWaitedMs: 0,
      errorCode: 'INSUFFICIENT_BALANCE',
    });
    expect(nonRetryable).toMatchObject({ shouldRetry: false, reason: 'non_retryable_error' });

    // Retry-After hint of 10s is capped to maxDelayMs (4000)
    const hinted = evaluateSelfServeRetry({
      policy,
      attemptsFailed: 1,
      totalWaitedMs: 0,
      errorCode: 'RATE_LIMITED',
      retryAfterMs: 10_000,
    });
    expect(hinted).toMatchObject({ shouldRetry: true, delayMs: 4000, nextAttempt: 2 });

    // Second retry exceeds remaining maxTotalWaitMs (4000 + 2000 > 5000)
    const budgetExceeded = evaluateSelfServeRetry({
      policy,
      attemptsFailed: 2,
      totalWaitedMs: 4000,
      errorCode: 'RATE_LIMITED',
    });
    expect(budgetExceeded).toMatchObject({ shouldRetry: false, reason: 'wait_budget_exceeded' });
  });

  it('fails closed on invalid policy parameters and out-of-range random values', () => {
    expect(() =>
      validateSelfServeBackoffPolicy({ ...DEFAULT_SELF_SERVE_BACKOFF_POLICY, maxDelayMs: 100 }),
    ).toThrow(SelfServeBackoffError);
    expect(() =>
      computeSelfServeBackoffMs(DEFAULT_SELF_SERVE_BACKOFF_POLICY, 0, 1.0),
    ).toThrow(SelfServeBackoffError);
  });
});
