/**
 * Batch payout backoff policy (#1745).
 *
 * Implements exponential backoff for batch payout transaction retries in
 * self-serve flows. When a batch payout fails (e.g., network issues, temporary
 * blockchain congestion), this policy determines retry timing with jitter.
 */

import {
  validateBackoffPolicy,
  computeBackoffDelayMs,
  shouldRetry,
  DEFAULT_BACKOFF_POLICY,
  type BackoffPolicy,
  type BackoffJitter,
} from '../../packages/agent-sdk/backoff_policy';

export { BackoffPolicyError } from '../../packages/agent-sdk/backoff_policy';
export type { BackoffPolicy, BackoffJitter };

/** Batch payout specific backoff configuration - more aggressive than receipt chain */
export const BATCH_PAYOUT_BACKOFF_POLICY: BackoffPolicy = {
  baseDelayMs: 5_000, // 5 seconds
  multiplier: 3,
  maxDelayMs: 300_000, // 5 minutes
  jitter: 'full',
  maxAttempts: 3,
};

export interface BatchPayoutRetryState {
  batchId: string;
  attemptsMade: number;
  lastAttemptAt: string;
  nextRetryAt: string;
  policy: BackoffPolicy;
  failureReason?: string;
}

/**
 * Calculate next retry time for a failed batch payout.
 */
export function scheduleBatchPayoutRetry(
  batchId: string,
  attemptsMade: number,
  failureReason?: string,
  now: number = Date.now(),
  policy: BackoffPolicy = BATCH_PAYOUT_BACKOFF_POLICY,
  random?: number
): BatchPayoutRetryState | null {
  const validated = validateBackoffPolicy(policy);
  
  if (!shouldRetry(validated, attemptsMade)) {
    return null; // Max attempts reached
  }

  const delayMs = computeBackoffDelayMs(validated, attemptsMade, random);
  const nextRetryAt = new Date(now + delayMs).toISOString();

  return {
    batchId,
    attemptsMade,
    lastAttemptAt: new Date(now).toISOString(),
    nextRetryAt,
    policy: validated,
    failureReason,
  };
}

/**
 * Check if a batch payout is ready for retry based on its retry state.
 */
export function isBatchPayoutReadyForRetry(state: BatchPayoutRetryState, now: number = Date.now()): boolean {
  const nextRetry = new Date(state.nextRetryAt).getTime();
  return now >= nextRetry;
}

/**
 * Determine if a failure is retryable based on the failure reason.
 */
export function isRetryableFailure(failureReason: string): boolean {
  const retryablePatterns = [
    'network',
    'timeout',
    'temporary',
    'congestion',
    'rate_limit',
    'unavailable',
  ];
  
  const lowerReason = failureReason.toLowerCase();
  return retryablePatterns.some((pattern) => lowerReason.includes(pattern));
}
