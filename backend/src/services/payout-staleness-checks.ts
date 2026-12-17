/**
 * Payout queue staleness checks — Issue #1842
 * Prevents processing of payouts that are too old or stale.
 * This hardens the payout queue against timing-based attacks and stale data processing.
 */

import { logger } from '../utils/logger.js';

export interface PayoutItem {
  id: string;
  batchId: string;
  createdAt: number;
  scheduledFor: number;
  status: string;
  amount: number;
  recipientId: string;
}

/** Maximum age a payout can have before being considered stale (in seconds). */
const MAX_PAYOUT_AGE_SECONDS = 24 * 60 * 60; // 24 hours

/** Maximum future schedule time (in seconds). */
const MAX_FUTURE_SCHEDULE_SECONDS = 7 * 24 * 60 * 60; // 7 days

/** Tolerance for clock skew (in seconds). */
const CLOCK_SKEW_TOLERANCE_SECONDS = 300; // 5 minutes

export class PayoutStalnessChecker {
  /**
   * Check if a payout is stale based on creation time.
   * Returns true if the payout is too old to process.
   */
  isStaleByAge(payout: PayoutItem, now: number = Math.floor(Date.now() / 1000)): boolean {
    const ageSeconds = now - payout.createdAt;
    return ageSeconds > MAX_PAYOUT_AGE_SECONDS;
  }

  /**
   * Check if a payout has an invalid schedule time.
   */
  hasInvalidSchedule(payout: PayoutItem, now: number = Math.floor(Date.now() / 1000)): boolean {
    // Schedule time cannot be in the past (excluding clock skew tolerance)
    if (payout.scheduledFor < now - CLOCK_SKEW_TOLERANCE_SECONDS) {
      return true;
    }

    // Schedule time cannot be too far in the future
    if (payout.scheduledFor > now + MAX_FUTURE_SCHEDULE_SECONDS) {
      return true;
    }

    return false;
  }

  /**
   * Check if a payout is ready for execution (scheduled time has passed).
   */
  isReadyForExecution(payout: PayoutItem, now: number = Math.floor(Date.now() / 1000)): boolean {
    return payout.scheduledFor <= now;
  }

  /**
   * Comprehensive staleness check that validates both age and schedule.
   * Returns validation result with error details if check fails.
   */
  validatePayout(payout: PayoutItem, now: number = Math.floor(Date.now() / 1000)): { valid: boolean; error?: string } {
    // Check if payout ID exists and is valid
    if (!payout.id || typeof payout.id !== 'string' || payout.id.trim().length === 0) {
      return { valid: false, error: 'Invalid payout ID' };
    }

    // Check if batch ID exists and is valid
    if (!payout.batchId || typeof payout.batchId !== 'string' || payout.batchId.trim().length === 0) {
      return { valid: false, error: 'Invalid batch ID' };
    }

    // Check timestamps are valid integers
    if (!Number.isSafeInteger(payout.createdAt) || payout.createdAt < 0) {
      return { valid: false, error: 'Invalid creation timestamp' };
    }

    if (!Number.isSafeInteger(payout.scheduledFor) || payout.scheduledFor < 0) {
      return { valid: false, error: 'Invalid scheduled timestamp' };
    }

    // Check amount is valid
    if (typeof payout.amount !== 'number' || !Number.isFinite(payout.amount) || payout.amount <= 0) {
      return { valid: false, error: 'Invalid payout amount' };
    }

    // Check recipient ID is valid
    if (!payout.recipientId || typeof payout.recipientId !== 'string' || payout.recipientId.trim().length === 0) {
      return { valid: false, error: 'Invalid recipient ID' };
    }

    // Check staleness by age
    if (this.isStaleByAge(payout, now)) {
      logger.warn('Rejecting stale payout', {
        payoutId: payout.id,
        ageSeconds: now - payout.createdAt,
        maxAgeSeconds: MAX_PAYOUT_AGE_SECONDS,
      });
      return { valid: false, error: 'Payout is too old to process' };
    }

    // Check schedule validity
    if (this.hasInvalidSchedule(payout, now)) {
      logger.warn('Rejecting payout with invalid schedule', {
        payoutId: payout.id,
        scheduledFor: payout.scheduledFor,
        now,
      });
      return { valid: false, error: 'Payout has an invalid schedule time' };
    }

    return { valid: true };
  }

  /**
   * Filter a batch of payouts, removing any that fail staleness checks.
   * Logs rejected payouts for auditing.
   */
  filterStalePayouts(payouts: PayoutItem[], now: number = Math.floor(Date.now() / 1000)): {
    valid: PayoutItem[];
    rejected: Array<{ payout: PayoutItem; reason: string }>;
  } {
    const valid: PayoutItem[] = [];
    const rejected: Array<{ payout: PayoutItem; reason: string }> = [];

    for (const payout of payouts) {
      const result = this.validatePayout(payout, now);
      if (result.valid) {
        valid.push(payout);
      } else {
        rejected.push({
          payout,
          reason: result.error || 'Unknown validation error',
        });
      }
    }

    if (rejected.length > 0) {
      logger.warn('Rejected stale payouts from batch', {
        rejectedCount: rejected.length,
        totalCount: payouts.length,
        reasons: rejected.map((r) => ({ payoutId: r.payout.id, reason: r.reason })),
      });
    }

    return { valid, rejected };
  }

  /**
   * Get metadata about staleness configuration for observability.
   */
  getConfig() {
    return {
      maxPayoutAgeSeconds: MAX_PAYOUT_AGE_SECONDS,
      maxFutureScheduleSeconds: MAX_FUTURE_SCHEDULE_SECONDS,
      clockSkewToleranceSeconds: CLOCK_SKEW_TOLERANCE_SECONDS,
    };
  }
}

export const payoutStalnessChecker = new PayoutStalnessChecker();
