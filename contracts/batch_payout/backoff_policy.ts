/**
 * Self-serve batch payout retry executor backed by `contracts/receipt_chain/backoff_policy` (#1745).
 */

import {
  DEFAULT_SELF_SERVE_BACKOFF_POLICY,
  evaluateSelfServeRetry,
  validateSelfServeBackoffPolicy,
  type SelfServeBackoffPolicy,
  type SelfServeBackoffTelemetryEvent,
} from '../receipt_chain/backoff_policy';

export interface BatchPayoutExecutionResult<T> {
  readonly ok: boolean;
  readonly value?: T;
  readonly attempts: number;
  readonly totalWaitedMs: number;
  readonly finalErrorCode?: string;
  readonly finalErrorMessage?: string;
}

export interface BatchPayoutRetryableError {
  code?: string;
  retryAfterMs?: number;
  message?: string;
}

export async function executeBatchPayoutWithBackoff<T>(
  operation: (attempt: number) => Promise<T>,
  options: {
    policy?: SelfServeBackoffPolicy;
    flow?: string;
    sleep?: (ms: number) => Promise<void>;
    random?: () => number;
    onEvent?: (event: SelfServeBackoffTelemetryEvent) => void;
  } = {},
): Promise<BatchPayoutExecutionResult<T>> {
  const policy = validateSelfServeBackoffPolicy(
    options.policy ?? DEFAULT_SELF_SERVE_BACKOFF_POLICY,
  );
  const flow = options.flow ?? 'batch_payout.self_serve';
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? (() => 0.5);

  let attempts = 0;
  let totalWaitedMs = 0;

  while (true) {
    attempts += 1;
    try {
      const value = await operation(attempts);
      options.onEvent?.({
        event: 'self_serve_backoff.succeeded',
        flow,
        attempt: attempts,
        delayMs: 0,
      });
      return Object.freeze({
        ok: true,
        value,
        attempts,
        totalWaitedMs,
      });
    } catch (err) {
      const typed = (typeof err === 'object' && err !== null ? err : {}) as BatchPayoutRetryableError;
      const errorCode = typeof typed.code === 'string' && typed.code ? typed.code : 'UNKNOWN_ERROR';
      const errorMessage = err instanceof Error ? err.message : String(err);

      const decision = evaluateSelfServeRetry({
        policy,
        attemptsFailed: attempts,
        totalWaitedMs,
        errorCode,
        retryAfterMs: typed.retryAfterMs,
        random: random(),
      });

      if (!decision.shouldRetry) {
        options.onEvent?.({
          event:
            decision.reason === 'non_retryable_error'
              ? 'self_serve_backoff.non_retryable'
              : 'self_serve_backoff.exhausted',
          flow,
          attempt: attempts,
          delayMs: 0,
          errorCode,
        });
        return Object.freeze({
          ok: false,
          attempts,
          totalWaitedMs,
          finalErrorCode: errorCode,
          finalErrorMessage: errorMessage,
        });
      }

      options.onEvent?.({
        event: 'self_serve_backoff.scheduled',
        flow,
        attempt: attempts,
        delayMs: decision.delayMs,
        errorCode,
      });
      await sleep(decision.delayMs);
      totalWaitedMs += decision.delayMs;
    }
  }
}
