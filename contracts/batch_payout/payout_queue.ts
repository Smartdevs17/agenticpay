/**
 * Payout queue enforcement — Issue #1827
 *
 * Hardens the payout queue against timing-based attacks and stale data processing
 * by enforcing input validation, age limits, and schedule constraints.
 *
 * Key protections:
 *   - Rejects payouts older than 24 hours (MAX_PAYOUT_AGE_SECONDS)
 *   - Rejects payouts scheduled in the past (beyond clock skew tolerance)
 *   - Rejects payouts scheduled more than 7 days in the future
 *   - Validates payout IDs, batch IDs, amounts, and recipient IDs
 *   - Integrates with PayoutStalnessChecker for comprehensive validation
 */

export const MAX_PAYOUT_AGE_SECONDS = 24 * 60 * 60; // 24 hours
export const MAX_FUTURE_SCHEDULE_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const CLOCK_SKEW_TOLERANCE_SECONDS = 300; // 5 minutes

export interface PayoutItem {
  id: string;
  batchId: string;
  createdAt: number;
  scheduledFor: number;
  status: string;
  amount: number;
  recipientId: string;
}

/**
 * Validates that a payout ID is non-empty and well-formed.
 */
export function validatePayoutId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.trim().length > 0
  );
}

/**
 * Validates that a batch ID is non-empty and well-formed.
 */
export function validateBatchId(batchId: unknown): batchId is string {
  return (
    typeof batchId === 'string' &&
    batchId.trim().length > 0
  );
}

/**
 * Validates that an amount is a positive finite number.
 */
export function validateAmount(amount: unknown): amount is number {
  return (
    typeof amount === 'number' &&
    Number.isFinite(amount) &&
    amount > 0
  );
}

/**
 * Validates that a recipient ID is non-empty and well-formed.
 */
export function validateRecipientId(recipientId: unknown): recipientId is string {
  return (
    typeof recipientId === 'string' &&
    recipientId.trim().length > 0
  );
}

/**
 * Comprehensive payout validation that mirrors the PayoutStalnessChecker logic.
 * Returns an array of error strings if validation fails, or an empty array if valid.
 */
export function validatePayout(payout: Record<string, unknown>): string[] {
  const errors: string[] = [];

  // Validate payout ID
  if (!validatePayoutId(payout.id)) {
    errors.push('Invalid payout ID');
  }

  // Validate batch ID
  if (!validateBatchId(payout.batchId)) {
    errors.push('Invalid batch ID');
  }

  // Validate timestamps are valid integers
  const createdAt = payout.createdAt;
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0) {
    errors.push('Invalid creation timestamp');
  }

  const scheduledFor = payout.scheduledFor;
  if (typeof scheduledFor !== 'number' || !Number.isSafeInteger(scheduledFor) || scheduledFor < 0) {
    errors.push('Invalid scheduled timestamp');
  }

  // Validate amount
  if (!validateAmount(payout.amount)) {
    errors.push('Invalid payout amount');
  }

  // Validate recipient ID
  if (!validateRecipientId(payout.recipientId)) {
    errors.push('Invalid recipient ID');
  }

  // Check age staleness: payout cannot be older than 24 hours
  const now = Math.floor(Date.now() / 1000);
  const ageSeconds = now - (createdAt as number);
  if (ageSeconds > MAX_PAYOUT_AGE_SECONDS) {
    errors.push('Payout is too old to process');
  }

  // Check schedule validity: schedule time cannot be in the past (beyond clock skew tolerance)
  if (scheduledFor < now - CLOCK_SKEW_TOLERANCE_SECONDS) {
    errors.push('Payout has an invalid schedule time (scheduled in the past)');
  }

  // Check future schedule limit: cannot be scheduled more than 7 days in the future
  if (scheduledFor > now + MAX_FUTURE_SCHEDULE_SECONDS) {
    errors.push('Payout schedule time exceeds maximum future limit');
  }

  return errors;
}

/**
 * Fuzz-tested payloads that should always be rejected by the payout queue.
 * Used for integration testing and CI fuzz runs.
 */
export const FUZZ_PAYLOADS: Record<string, Record<string, unknown>> = {
  stale_payout: {
    id: 'payout_ stale_12345',
    batchId: 'batch_stale',
    createdAt: Math.floor(Date.now() / 1000) - 3600 * 25 * 60 * 60, // 25 hours ago
    scheduledFor: Math.floor(Date.now() / 1000) - 3600 * 2 * 60 * 60, // 2 hours ago
    status: 'pending',
    amount: 1000,
    recipientId: 'recipient_abc',
  },
  future_schedule_too_far: {
    id: 'payout_far_future',
    batchId: 'batch_future',
    createdAt: Math.floor(Date.now() / 1000),
    scheduledFor: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60, // 30 days future
    status: 'pending',
    amount: 1000,
    recipientId: 'recipient_def',
  },
  negative_amount: {
    id: 'payout_neg_amount',
    batchId: 'batch_neg',
    createdAt: Math.floor(Date.now() / 1000),
    scheduledFor: Math.floor(Date.now() / 1000) + 86400,
    status: 'pending',
    amount: -100,
    recipientId: 'recipient_ghi',
  },
  zero_amount: {
    id: 'payout_zero_amount',
    batchId: 'batch_zero',
    createdAt: Math.floor(Date.now() / 1000),
    scheduledFor: Math.floor(Date.now() / 1000) + 86400,
    status: 'pending',
    amount: 0,
    recipientId: 'recipient_jkl',
  },
  invalid_timestamps: {
    id: 'payout_bad_ts',
    batchId: 'batch_bad',
    createdAt: 'not_a_number',
    scheduledFor: -1,
    status: 'pending',
    amount: 1000,
    recipientId: 'recipient_mno',
  },
  missing_fields: {
    id: '',
    batchId: '',
    createdAt: undefined,
    scheduledFor: undefined,
    status: '',
    amount: undefined,
    recipientId: '',
  },
};

export type FuzzPayloadKey = keyof typeof FUZZ_PAYLOADS;
