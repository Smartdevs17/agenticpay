/**
 * Receipt chain backoff policy (#1745).
 *
 * Implements exponential backoff for receipt chain verification retries in
 * self-serve flows. When a receipt verification fails, this policy determines
 * the delay before the next retry attempt, with configurable jitter to avoid
 * thundering herd problems.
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

/** Receipt chain specific backoff configuration */
export const RECEIPT_CHAIN_BACKOFF_POLICY: BackoffPolicy = {
  baseDelayMs: 2_000, // 2 seconds
  multiplier: 2.5,
  maxDelayMs: 120_000, // 2 minutes
  jitter: 'equal',
  maxAttempts: 4,
};

export interface ReceiptChainRetryState {
  receiptId: string;
  attemptsMade: number;
  lastAttemptAt: string;
  nextRetryAt: string;
  policy: BackoffPolicy;
}

/**
 * Calculate next retry time for a failed receipt verification.
 */
export function scheduleReceiptChainRetry(
  receiptId: string,
  attemptsMade: number,
  now: number = Date.now(),
  policy: BackoffPolicy = RECEIPT_CHAIN_BACKOFF_POLICY,
  random?: number
): ReceiptChainRetryState | null {
  const validated = validateBackoffPolicy(policy);
  
  if (!shouldRetry(validated, attemptsMade)) {
    return null; // Max attempts reached
  }

  const delayMs = computeBackoffDelayMs(validated, attemptsMade, random);
  const nextRetryAt = new Date(now + delayMs).toISOString();

  return {
    receiptId,
    attemptsMade,
    lastAttemptAt: new Date(now).toISOString(),
    nextRetryAt,
    policy: validated,
  };
}

/**
 * Check if a receipt is ready for retry based on its retry state.
 */
export function isReceiptReadyForRetry(state: ReceiptChainRetryState, now: number = Date.now()): boolean {
  const nextRetry = new Date(state.nextRetryAt).getTime();
  return now >= nextRetry;
}
