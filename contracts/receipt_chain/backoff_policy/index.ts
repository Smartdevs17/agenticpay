/**
 * Backoff policy engine for self-serve flows (#1745).
 *
 * Dependency-free, deterministic exponential backoff with jitter, cumulative
 * wait-budget capping (`maxTotalWaitMs`), explicit retryable-error filtering,
 * and structured observability hooks. Consumed by
 * `contracts/batch_payout/backoff_policy.ts`.
 */

export type SelfServeJitterMode = 'none' | 'equal' | 'full';

export interface SelfServeBackoffPolicy {
  readonly baseDelayMs: number;
  readonly multiplier: number;
  readonly maxDelayMs: number;
  readonly maxAttempts: number;
  /** Maximum cumulative delay across all retries so self-serve UX stays bounded. */
  readonly maxTotalWaitMs: number;
  readonly jitter: SelfServeJitterMode;
  readonly retryableErrorCodes: readonly string[];
}

export interface SelfServeRetryDecision {
  readonly shouldRetry: boolean;
  readonly delayMs: number;
  readonly reason: 'retry_scheduled' | 'non_retryable_error' | 'max_attempts_reached' | 'wait_budget_exceeded';
  readonly nextAttempt: number;
}

export interface SelfServeBackoffTelemetryEvent {
  readonly event:
    | 'self_serve_backoff.scheduled'
    | 'self_serve_backoff.exhausted'
    | 'self_serve_backoff.non_retryable'
    | 'self_serve_backoff.succeeded';
  readonly flow: string;
  readonly attempt: number;
  readonly delayMs: number;
  readonly errorCode?: string;
}

export class SelfServeBackoffError extends Error {
  readonly code: 'INVALID_POLICY' | 'INVALID_INPUT';

  constructor(code: 'INVALID_POLICY' | 'INVALID_INPUT', message: string) {
    super(message);
    this.name = 'SelfServeBackoffError';
    this.code = code;
  }
}

export const DEFAULT_SELF_SERVE_RETRYABLE_CODES: readonly string[] = Object.freeze([
  'RATE_LIMITED',
  'RPC_TIMEOUT',
  'RPC_UNAVAILABLE',
  'NETWORK_ERROR',
  'TX_CONGESTED',
]);

export const DEFAULT_SELF_SERVE_BACKOFF_POLICY: SelfServeBackoffPolicy = Object.freeze({
  baseDelayMs: 500,
  multiplier: 2,
  maxDelayMs: 10_000,
  maxAttempts: 4,
  maxTotalWaitMs: 20_000,
  jitter: 'equal',
  retryableErrorCodes: DEFAULT_SELF_SERVE_RETRYABLE_CODES,
});

const JITTER_MODES: readonly SelfServeJitterMode[] = ['none', 'equal', 'full'];

export function validateSelfServeBackoffPolicy(input: unknown): SelfServeBackoffPolicy {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new SelfServeBackoffError('INVALID_POLICY', 'backoff policy must be an object');
  }
  const data = input as Record<string, unknown>;
  const { baseDelayMs, multiplier, maxDelayMs, maxAttempts, maxTotalWaitMs, jitter, retryableErrorCodes } = data;

  if (typeof baseDelayMs !== 'number' || !Number.isSafeInteger(baseDelayMs) || baseDelayMs < 1 || baseDelayMs > 60_000) {
    throw new SelfServeBackoffError('INVALID_POLICY', 'baseDelayMs must be an integer from 1 to 60000');
  }
  if (typeof multiplier !== 'number' || !Number.isFinite(multiplier) || multiplier < 1 || multiplier > 10) {
    throw new SelfServeBackoffError('INVALID_POLICY', 'multiplier must be between 1 and 10');
  }
  if (typeof maxDelayMs !== 'number' || !Number.isSafeInteger(maxDelayMs) || maxDelayMs < baseDelayMs || maxDelayMs > 300_000) {
    throw new SelfServeBackoffError('INVALID_POLICY', 'maxDelayMs must be >= baseDelayMs and <= 300000');
  }
  if (typeof maxAttempts !== 'number' || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
    throw new SelfServeBackoffError('INVALID_POLICY', 'maxAttempts must be an integer from 1 to 10');
  }
  if (typeof maxTotalWaitMs !== 'number' || !Number.isSafeInteger(maxTotalWaitMs) || maxTotalWaitMs < baseDelayMs || maxTotalWaitMs > 600_000) {
    throw new SelfServeBackoffError('INVALID_POLICY', 'maxTotalWaitMs must be >= baseDelayMs and <= 600000');
  }
  if (typeof jitter !== 'string' || !JITTER_MODES.includes(jitter as SelfServeJitterMode)) {
    throw new SelfServeBackoffError('INVALID_POLICY', 'jitter must be none, equal, or full');
  }
  if (!Array.isArray(retryableErrorCodes) || !retryableErrorCodes.every((c) => typeof c === 'string' && c.trim().length > 0)) {
    throw new SelfServeBackoffError('INVALID_POLICY', 'retryableErrorCodes must be a list of non-empty strings');
  }

  return Object.freeze({
    baseDelayMs,
    multiplier,
    maxDelayMs,
    maxAttempts,
    maxTotalWaitMs,
    jitter: jitter as SelfServeJitterMode,
    retryableErrorCodes: Object.freeze([...new Set(retryableErrorCodes.map((c) => c.trim()))]),
  });
}

export function computeSelfServeBackoffMs(
  policy: SelfServeBackoffPolicy,
  attemptsFailed: number,
  random = 0.5,
): number {
  const validated = validateSelfServeBackoffPolicy(policy);
  if (!Number.isSafeInteger(attemptsFailed) || attemptsFailed < 0) {
    throw new SelfServeBackoffError('INVALID_INPUT', 'attemptsFailed must be a non-negative integer');
  }
  if (!Number.isFinite(random) || random < 0 || random >= 1) {
    throw new SelfServeBackoffError('INVALID_INPUT', 'random must be in [0, 1)');
  }

  const raw = Math.min(validated.maxDelayMs, Math.round(validated.baseDelayMs * validated.multiplier ** attemptsFailed));
  if (validated.jitter === 'none') return raw;
  if (validated.jitter === 'equal') {
    const half = Math.floor(raw / 2);
    return half + Math.floor((raw - half) * random);
  }
  return Math.floor(raw * random);
}

export function evaluateSelfServeRetry(input: {
  policy: SelfServeBackoffPolicy;
  attemptsFailed: number;
  totalWaitedMs: number;
  errorCode: string;
  retryAfterMs?: number;
  random?: number;
}): SelfServeRetryDecision {
  const validated = validateSelfServeBackoffPolicy(input.policy);
  if (!Number.isSafeInteger(input.attemptsFailed) || input.attemptsFailed < 1) {
    throw new SelfServeBackoffError('INVALID_INPUT', 'attemptsFailed must be >= 1');
  }
  if (!Number.isFinite(input.totalWaitedMs) || input.totalWaitedMs < 0) {
    throw new SelfServeBackoffError('INVALID_INPUT', 'totalWaitedMs must be >= 0');
  }

  if (!validated.retryableErrorCodes.includes(input.errorCode)) {
    return Object.freeze({
      shouldRetry: false,
      delayMs: 0,
      reason: 'non_retryable_error',
      nextAttempt: input.attemptsFailed,
    });
  }

  if (input.attemptsFailed >= validated.maxAttempts) {
    return Object.freeze({
      shouldRetry: false,
      delayMs: 0,
      reason: 'max_attempts_reached',
      nextAttempt: input.attemptsFailed,
    });
  }

  const computed = computeSelfServeBackoffMs(validated, input.attemptsFailed - 1, input.random ?? 0.5);
  const hinted =
    input.retryAfterMs !== undefined && Number.isFinite(input.retryAfterMs) && input.retryAfterMs > 0
      ? Math.min(validated.maxDelayMs, Math.ceil(input.retryAfterMs))
      : 0;
  const delayMs = Math.max(computed, hinted);

  if (input.totalWaitedMs + delayMs > validated.maxTotalWaitMs) {
    return Object.freeze({
      shouldRetry: false,
      delayMs: 0,
      reason: 'wait_budget_exceeded',
      nextAttempt: input.attemptsFailed,
    });
  }

  return Object.freeze({
    shouldRetry: true,
    delayMs,
    reason: 'retry_scheduled',
    nextAttempt: input.attemptsFailed + 1,
  });
}
