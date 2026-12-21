/**
 * Shared backoff policy (#1770).
 *
 * One validated policy shape for event retries, used by the backend retry job
 * manifest (`backend/src/events/backoff_policy.ts`). Dependency free and
 * deterministic: the caller supplies the random value for jitter, so tests and
 * replays compute the same delay.
 */

export type BackoffJitter = 'none' | 'equal' | 'full';

export interface BackoffPolicy {
  /** Delay after the first failure, in milliseconds. */
  baseDelayMs: number;
  /** Delay multiplier between attempts. */
  multiplier: number;
  /** Upper bound for any single delay. */
  maxDelayMs: number;
  jitter: BackoffJitter;
  /** Total attempts allowed, including the first one. */
  maxAttempts: number;
}

export type BackoffPolicyErrorCode = 'INVALID_POLICY' | 'INVALID_ATTEMPT' | 'INVALID_RANDOM';

export class BackoffPolicyError extends Error {
  readonly code: BackoffPolicyErrorCode;

  constructor(code: BackoffPolicyErrorCode, message: string) {
    super(message);
    this.name = 'BackoffPolicyError';
    this.code = code;
  }
}

const JITTERS: readonly BackoffJitter[] = ['none', 'equal', 'full'];
export const DEFAULT_BACKOFF_POLICY: BackoffPolicy = {
  baseDelayMs: 1_000,
  multiplier: 2,
  maxDelayMs: 300_000,
  jitter: 'equal',
  maxAttempts: 5,
};

function invalid(message: string): never {
  throw new BackoffPolicyError('INVALID_POLICY', message);
}

/** Validate and copy a policy. Unknown shapes fail closed. */
export function validateBackoffPolicy(input: unknown): BackoffPolicy {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) invalid('backoff policy must be an object');
  const data = input as Record<string, unknown>;
  const baseDelayMs = data.baseDelayMs;
  const multiplier = data.multiplier;
  const maxDelayMs = data.maxDelayMs;
  const maxAttempts = data.maxAttempts;
  const jitter = data.jitter;
  if (typeof baseDelayMs !== 'number' || !Number.isSafeInteger(baseDelayMs) || baseDelayMs < 1 || baseDelayMs > 3_600_000) {
    invalid('baseDelayMs must be an integer from 1 to 3600000');
  }
  if (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier < 1 || multiplier > 10) {
    invalid('multiplier must be between 1 and 10');
  }
  if (typeof maxDelayMs !== 'number' || !Number.isSafeInteger(maxDelayMs) || maxDelayMs < baseDelayMs || maxDelayMs > 86_400_000) {
    invalid('maxDelayMs must be an integer not below baseDelayMs and at most 86400000');
  }
  if (typeof jitter !== 'string' || !JITTERS.includes(jitter as BackoffJitter)) {
    invalid('jitter must be none, equal or full');
  }
  if (typeof maxAttempts !== 'number' || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
    invalid('maxAttempts must be an integer from 1 to 20');
  }
  return { baseDelayMs, multiplier, maxDelayMs, jitter: jitter as BackoffJitter, maxAttempts };
}

/** True when another attempt is allowed after `attemptsMade` failures. */
export function shouldRetry(policy: BackoffPolicy, attemptsMade: number): boolean {
  const validated = validateBackoffPolicy(policy);
  if (!Number.isSafeInteger(attemptsMade) || attemptsMade < 0) {
    throw new BackoffPolicyError('INVALID_ATTEMPT', 'attemptsMade must be a non-negative integer');
  }
  return attemptsMade < validated.maxAttempts;
}

/**
 * Delay before the next attempt after `attemptsMade` failures.
 * `random` is in [0, 1); the default 0.5 gives the midpoint for equal jitter.
 */
export function computeBackoffDelayMs(policy: BackoffPolicy, attemptsMade: number, random = 0.5): number {
  const validated = validateBackoffPolicy(policy);
  if (!Number.isSafeInteger(attemptsMade) || attemptsMade < 0) {
    throw new BackoffPolicyError('INVALID_ATTEMPT', 'attemptsMade must be a non-negative integer');
  }
  if (typeof random !== 'number' || !Number.isFinite(random) || random < 0 || random >= 1) {
    throw new BackoffPolicyError('INVALID_RANDOM', 'random must be in [0, 1)');
  }
  const raw = validated.baseDelayMs * validated.multiplier ** attemptsMade;
  const capped = Math.min(validated.maxDelayMs, raw);
  switch (validated.jitter) {
    case 'none':
      return Math.floor(capped);
    case 'full':
      return Math.floor(capped * random);
    case 'equal':
    default:
      return Math.floor(capped / 2 + (capped / 2) * random);
  }
}
