/**
 * Fraud signal batch evaluation with partial-failure semantics (#1718).
 *
 * Reuses the canonical signal normalisation and vocabulary from
 * `packages/agent-sdk/fraud_signal` without duplicating validation logic.
 * Evaluates batches with per-item fault isolation so malformed inputs,
 * duplicate IDs, provider throws, or per-item timeouts never abort healthy
 * signals in the same batch.
 */

import {
  normaliseFraudSignal,
  type FraudSignalAction,
  type FraudSignalIssue,
  type FraudSignalObserver,
  type NormalisedFraudSignal,
} from '../../../../packages/agent-sdk/fraud_signal';

export const MAX_FRAUD_SIGNAL_BATCH_SIZE = 100;
export const DEFAULT_FRAUD_SIGNAL_CONCURRENCY = 10;
export const DEFAULT_ITEM_TIMEOUT_MS = 5_000;

export type FraudSignalFailureReason =
  | 'validation_failed'
  | 'duplicate_signal_id'
  | 'evaluator_error'
  | 'evaluator_timeout';

export type PartialFailureBatchStatus = 'succeeded' | 'partial_failure' | 'failed';

export interface FraudSignalEvaluationAdjustment {
  /** Optional provider confidence score in basis points (0..10000). */
  providerScoreBps?: number;
  /** Optional escalated or overridden action from the risk evaluator. */
  overrideAction?: FraudSignalAction;
}

export type FraudSignalEvaluator = (
  signal: NormalisedFraudSignal,
) => Promise<FraudSignalEvaluationAdjustment | void> | FraudSignalEvaluationAdjustment | void;

export interface FraudSignalItemSuccess {
  index: number;
  status: 'succeeded';
  signal: NormalisedFraudSignal;
  effectiveAction: FraudSignalAction;
  providerScoreBps?: number;
  escalated: boolean;
  durationMs: number;
}

export interface FraudSignalItemFailure {
  index: number;
  status: 'failed';
  reason: FraudSignalFailureReason;
  retryable: boolean;
  signalId?: string;
  issues?: FraudSignalIssue[];
  error?: string;
  durationMs: number;
}

export type FraudSignalItemOutcome = FraudSignalItemSuccess | FraudSignalItemFailure;

export interface FraudSignalBatchSummary {
  total: number;
  succeededCount: number;
  failedCount: number;
  retryableFailedCount: number;
  nonRetryableFailedCount: number;
  actionCounts: Record<FraudSignalAction, number>;
  highestAction: FraudSignalAction | null;
  failureCountsByReason: Record<FraudSignalFailureReason, number>;
  totalDurationMs: number;
}

export interface FraudSignalBatchResult {
  traceId: string;
  status: PartialFailureBatchStatus;
  outcomes: FraudSignalItemOutcome[];
  succeeded: FraudSignalItemSuccess[];
  failed: FraudSignalItemFailure[];
  summary: FraudSignalBatchSummary;
}

export interface FraudSignalBatchLogEntry {
  level: 'info' | 'warn' | 'error';
  event:
    | 'fraud_signal.batch.started'
    | 'fraud_signal.item.failed'
    | 'fraud_signal.batch.completed';
  traceId: string;
  timestamp: string;
  attributes: Record<string, string | number | boolean>;
}

export interface FraudSignalBatchMetric {
  name:
    | 'fraud_signal_batch_total'
    | 'fraud_signal_item_total'
    | 'fraud_signal_batch_duration_ms';
  value: number;
  tags: Record<string, string>;
}

export interface FraudSignalBatchTraceSpan {
  name: 'fraud_signal.evaluate_batch';
  traceId: string;
  status: PartialFailureBatchStatus;
  durationMs: number;
  attributes: Record<string, string | number>;
}

export interface FraudSignalBatchTelemetry {
  onLog?(entry: FraudSignalBatchLogEntry): void;
  onMetric?(metric: FraudSignalBatchMetric): void;
  onTrace?(span: FraudSignalBatchTraceSpan): void;
  signalObserver?: FraudSignalObserver;
}

export interface EvaluateFraudSignalBatchOptions {
  traceId?: string;
  evaluator?: FraudSignalEvaluator;
  concurrency?: number;
  itemTimeoutMs?: number;
  telemetry?: FraudSignalBatchTelemetry;
  now?: () => number;
}

export interface RetryableFraudSignalItem {
  index: number;
  raw: unknown;
  reason: FraudSignalFailureReason;
  error?: string;
}

export interface FraudSignalProcessorMetrics {
  batchesProcessed: number;
  batchesSucceeded: number;
  batchesPartialFailure: number;
  batchesFailed: number;
  itemsSucceeded: number;
  itemsFailed: number;
}

export class FraudSignalBatchInputError extends Error {
  readonly code: 'INVALID_BATCH' | 'INVALID_OPTIONS';

  constructor(code: 'INVALID_BATCH' | 'INVALID_OPTIONS', message: string) {
    super(message);
    this.name = 'FraudSignalBatchInputError';
    this.code = code;
  }
}

const ACTION_RANK: Readonly<Record<FraudSignalAction, number>> = {
  monitor: 0,
  review: 1,
  block: 2,
};

function isValidAction(value: unknown): value is FraudSignalAction {
  return value === 'monitor' || value === 'review' || value === 'block';
}

function safeCall(fn: (() => void) | undefined): void {
  if (!fn) return;
  try {
    fn();
  } catch {
    // Observability hooks must never interrupt fraud signal evaluation.
  }
}

function defaultTraceId(nowMs: number): string {
  return `fsb_${nowMs.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

class ItemTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Fraud signal evaluator timed out after ${timeoutMs}ms`);
    this.name = 'ItemTimeoutError';
  }
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new ItemTimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function validateBatchInput(
  rawSignals: unknown,
  options: EvaluateFraudSignalBatchOptions,
): { concurrency: number; itemTimeoutMs: number } {
  if (!Array.isArray(rawSignals)) {
    throw new FraudSignalBatchInputError('INVALID_BATCH', 'rawSignals must be an array');
  }
  if (rawSignals.length === 0) {
    throw new FraudSignalBatchInputError('INVALID_BATCH', 'rawSignals must contain at least 1 item');
  }
  if (rawSignals.length > MAX_FRAUD_SIGNAL_BATCH_SIZE) {
    throw new FraudSignalBatchInputError(
      'INVALID_BATCH',
      `rawSignals exceeds maximum batch size of ${MAX_FRAUD_SIGNAL_BATCH_SIZE}`,
    );
  }

  const concurrency = options.concurrency ?? DEFAULT_FRAUD_SIGNAL_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_FRAUD_SIGNAL_BATCH_SIZE) {
    throw new FraudSignalBatchInputError(
      'INVALID_OPTIONS',
      `concurrency must be an integer between 1 and ${MAX_FRAUD_SIGNAL_BATCH_SIZE}`,
    );
  }

  const itemTimeoutMs = options.itemTimeoutMs ?? DEFAULT_ITEM_TIMEOUT_MS;
  if (!Number.isFinite(itemTimeoutMs) || itemTimeoutMs <= 0) {
    throw new FraudSignalBatchInputError('INVALID_OPTIONS', 'itemTimeoutMs must be a positive number');
  }

  return { concurrency, itemTimeoutMs };
}

function buildSummary(
  outcomes: readonly FraudSignalItemOutcome[],
  totalDurationMs: number,
): FraudSignalBatchSummary {
  const actionCounts: Record<FraudSignalAction, number> = {
    monitor: 0,
    review: 0,
    block: 0,
  };
  const failureCountsByReason: Record<FraudSignalFailureReason, number> = {
    validation_failed: 0,
    duplicate_signal_id: 0,
    evaluator_error: 0,
    evaluator_timeout: 0,
  };

  let succeededCount = 0;
  let failedCount = 0;
  let retryableFailedCount = 0;
  let highestAction: FraudSignalAction | null = null;

  for (const outcome of outcomes) {
    if (outcome.status === 'succeeded') {
      succeededCount += 1;
      actionCounts[outcome.effectiveAction] += 1;
      if (
        highestAction === null ||
        ACTION_RANK[outcome.effectiveAction] > ACTION_RANK[highestAction]
      ) {
        highestAction = outcome.effectiveAction;
      }
    } else {
      failedCount += 1;
      failureCountsByReason[outcome.reason] += 1;
      if (outcome.retryable) retryableFailedCount += 1;
    }
  }

  return {
    total: outcomes.length,
    succeededCount,
    failedCount,
    retryableFailedCount,
    nonRetryableFailedCount: failedCount - retryableFailedCount,
    actionCounts,
    highestAction,
    failureCountsByReason,
    totalDurationMs,
  };
}

function deriveBatchStatus(succeededCount: number, failedCount: number): PartialFailureBatchStatus {
  if (failedCount === 0) return 'succeeded';
  if (succeededCount === 0) return 'failed';
  return 'partial_failure';
}

/**
 * Evaluates a batch of raw fraud signals with strict per-item fault isolation
 * and partial-failure semantics.
 */
export async function evaluateFraudSignalBatch(
  rawSignals: readonly unknown[],
  options: EvaluateFraudSignalBatchOptions = {},
): Promise<FraudSignalBatchResult> {
  const { concurrency, itemTimeoutMs } = validateBatchInput(rawSignals, options);
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const traceId = options.traceId?.trim() || defaultTraceId(startedAt);
  const telemetry = options.telemetry;

  safeCall(() =>
    telemetry?.onLog?.({
      level: 'info',
      event: 'fraud_signal.batch.started',
      traceId,
      timestamp: new Date(startedAt).toISOString(),
      attributes: { batchSize: rawSignals.length, concurrency },
    }),
  );

  // Pre-normalise sequentially so duplicate detection is deterministic by input order.
  const seenIds = new Set<string>();
  const prepared: Array<
    | { kind: 'ready'; index: number; signal: NormalisedFraudSignal; normDurationMs: number }
    | { kind: 'failed'; outcome: FraudSignalItemFailure }
  > = [];

  for (let index = 0; index < rawSignals.length; index += 1) {
    const itemStart = now();
    const result = normaliseFraudSignal(rawSignals[index], telemetry?.signalObserver);
    const normDurationMs = Math.max(0, now() - itemStart);

    if (!result.ok) {
      prepared.push({
        kind: 'failed',
        outcome: {
          index,
          status: 'failed',
          reason: 'validation_failed',
          retryable: false,
          issues: result.issues,
          error: result.issues.map((i) => `${i.field}: ${i.message}`).join('; '),
          durationMs: normDurationMs,
        },
      });
      continue;
    }

    if (seenIds.has(result.signal.id)) {
      prepared.push({
        kind: 'failed',
        outcome: {
          index,
          status: 'failed',
          reason: 'duplicate_signal_id',
          retryable: false,
          signalId: result.signal.id,
          error: `Duplicate fraud signal id "${result.signal.id}" in batch`,
          durationMs: normDurationMs,
        },
      });
      continue;
    }

    seenIds.add(result.signal.id);
    prepared.push({ kind: 'ready', index, signal: result.signal, normDurationMs });
  }

  const outcomes: FraudSignalItemOutcome[] = new Array(rawSignals.length);

  // Evaluate ready items with bounded concurrency and per-item timeout isolation.
  let cursor = 0;
  const workerCount = Math.min(concurrency, prepared.length);

  const runWorker = async (): Promise<void> => {
    while (cursor < prepared.length) {
      const currentIndex = cursor;
      cursor += 1;
      const entry = prepared[currentIndex];

      if (entry.kind === 'failed') {
        outcomes[entry.outcome.index] = entry.outcome;
        continue;
      }

      const evalStart = now();
      try {
        let adjustment: FraudSignalEvaluationAdjustment | void;
        if (options.evaluator) {
          adjustment = await runWithTimeout(
            Promise.resolve().then(() => options.evaluator!(entry.signal)),
            itemTimeoutMs,
          );
        }

        let effectiveAction = entry.signal.recommendedAction;
        let providerScoreBps: number | undefined;
        let escalated = false;

        if (adjustment) {
          if (adjustment.providerScoreBps !== undefined) {
            if (
              typeof adjustment.providerScoreBps !== 'number' ||
              !Number.isInteger(adjustment.providerScoreBps) ||
              adjustment.providerScoreBps < 0 ||
              adjustment.providerScoreBps > 10_000
            ) {
              throw new Error('providerScoreBps must be an integer between 0 and 10000');
            }
            providerScoreBps = adjustment.providerScoreBps;
          }
          if (adjustment.overrideAction !== undefined) {
            if (!isValidAction(adjustment.overrideAction)) {
              throw new Error('overrideAction must be monitor, review, or block');
            }
            effectiveAction = adjustment.overrideAction;
            escalated = ACTION_RANK[effectiveAction] > ACTION_RANK[entry.signal.recommendedAction];
          }
        }

        outcomes[entry.index] = {
          index: entry.index,
          status: 'succeeded',
          signal: entry.signal,
          effectiveAction,
          ...(providerScoreBps !== undefined ? { providerScoreBps } : {}),
          escalated,
          durationMs: entry.normDurationMs + Math.max(0, now() - evalStart),
        };
      } catch (err) {
        const isTimeout = err instanceof ItemTimeoutError;
        const message = err instanceof Error ? err.message : String(err);
        outcomes[entry.index] = {
          index: entry.index,
          status: 'failed',
          reason: isTimeout ? 'evaluator_timeout' : 'evaluator_error',
          retryable: true,
          signalId: entry.signal.id,
          error: message,
          durationMs: entry.normDurationMs + Math.max(0, now() - evalStart),
        };
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  const completedAt = now();
  const totalDurationMs = Math.max(0, completedAt - startedAt);
  const summary = buildSummary(outcomes, totalDurationMs);
  const status = deriveBatchStatus(summary.succeededCount, summary.failedCount);

  const succeeded: FraudSignalItemSuccess[] = [];
  const failed: FraudSignalItemFailure[] = [];

  for (const outcome of outcomes) {
    if (outcome.status === 'succeeded') {
      succeeded.push(outcome);
      safeCall(() =>
        telemetry?.onMetric?.({
          name: 'fraud_signal_item_total',
          value: 1,
          tags: { status: 'succeeded', action: outcome.effectiveAction },
        }),
      );
    } else {
      failed.push(outcome);
      safeCall(() =>
        telemetry?.onLog?.({
          level: outcome.retryable ? 'warn' : 'error',
          event: 'fraud_signal.item.failed',
          traceId,
          timestamp: new Date(completedAt).toISOString(),
          attributes: {
            index: outcome.index,
            reason: outcome.reason,
            retryable: outcome.retryable,
          },
        }),
      );
      safeCall(() =>
        telemetry?.onMetric?.({
          name: 'fraud_signal_item_total',
          value: 1,
          tags: {
            status: 'failed',
            reason: outcome.reason,
            retryable: String(outcome.retryable),
          },
        }),
      );
    }
  }

  safeCall(() =>
    telemetry?.onMetric?.({
      name: 'fraud_signal_batch_total',
      value: 1,
      tags: { status },
    }),
  );
  safeCall(() =>
    telemetry?.onMetric?.({
      name: 'fraud_signal_batch_duration_ms',
      value: totalDurationMs,
      tags: { status },
    }),
  );
  safeCall(() =>
    telemetry?.onTrace?.({
      name: 'fraud_signal.evaluate_batch',
      traceId,
      status,
      durationMs: totalDurationMs,
      attributes: {
        total: summary.total,
        succeeded: summary.succeededCount,
        failed: summary.failedCount,
        retryableFailed: summary.retryableFailedCount,
      },
    }),
  );
  safeCall(() =>
    telemetry?.onLog?.({
      level: status === 'succeeded' ? 'info' : status === 'partial_failure' ? 'warn' : 'error',
      event: 'fraud_signal.batch.completed',
      traceId,
      timestamp: new Date(completedAt).toISOString(),
      attributes: {
        status,
        total: summary.total,
        succeededCount: summary.succeededCount,
        failedCount: summary.failedCount,
        retryableFailedCount: summary.retryableFailedCount,
        durationMs: totalDurationMs,
      },
    }),
  );

  return {
    traceId,
    status,
    outcomes,
    succeeded,
    failed,
    summary,
  };
}

/**
 * Extracts only the retryable failed items from a batch result, paired with
 * their original raw payloads, so callers can retry transient failures cleanly.
 */
export function extractRetryableFraudSignals(
  result: FraudSignalBatchResult,
  rawSignals: readonly unknown[],
): RetryableFraudSignalItem[] {
  const retryable: RetryableFraudSignalItem[] = [];
  for (const failure of result.failed) {
    if (!failure.retryable) continue;
    if (failure.index < 0 || failure.index >= rawSignals.length) continue;
    retryable.push({
      index: failure.index,
      raw: rawSignals[failure.index],
      reason: failure.reason,
      error: failure.error,
    });
  }
  return retryable;
}

/**
 * Stateful batch processor with shared evaluator/telemetry defaults and
 * cumulative operational metrics.
 */
export class FraudSignalBatchProcessor {
  private readonly defaults: EvaluateFraudSignalBatchOptions;
  private readonly metrics: FraudSignalProcessorMetrics = {
    batchesProcessed: 0,
    batchesSucceeded: 0,
    batchesPartialFailure: 0,
    batchesFailed: 0,
    itemsSucceeded: 0,
    itemsFailed: 0,
  };

  constructor(defaults: EvaluateFraudSignalBatchOptions = {}) {
    this.defaults = defaults;
  }

  async evaluateBatch(
    rawSignals: readonly unknown[],
    overrides: EvaluateFraudSignalBatchOptions = {},
  ): Promise<FraudSignalBatchResult> {
    const result = await evaluateFraudSignalBatch(rawSignals, {
      ...this.defaults,
      ...overrides,
      telemetry: overrides.telemetry ?? this.defaults.telemetry,
    });

    this.metrics.batchesProcessed += 1;
    if (result.status === 'succeeded') this.metrics.batchesSucceeded += 1;
    else if (result.status === 'partial_failure') this.metrics.batchesPartialFailure += 1;
    else this.metrics.batchesFailed += 1;

    this.metrics.itemsSucceeded += result.summary.succeededCount;
    this.metrics.itemsFailed += result.summary.failedCount;
    return result;
  }

  getMetrics(): FraudSignalProcessorMetrics {
    return { ...this.metrics };
  }
}
