/**
 * Developer Portal controller and view-model helpers for Fraud Signal batch
 * evaluation with partial-failure semantics (#1718).
 *
 * Delegates all normalisation, isolation, and retry selection to
 * `backend/src/lib/fraud_signal` without duplicating domain rules.
 */

import {
  FraudSignalBatchProcessor,
  extractRetryableFraudSignals,
  type EvaluateFraudSignalBatchOptions,
  type FraudSignalBatchLogEntry,
  type FraudSignalBatchMetric,
  type FraudSignalBatchResult,
  type FraudSignalBatchSummary,
  type FraudSignalBatchTraceSpan,
  type FraudSignalFailureReason,
  type FraudSignalItemFailure,
  type FraudSignalItemOutcome,
  type FraudSignalItemSuccess,
  type FraudSignalProcessorMetrics,
  type PartialFailureBatchStatus,
} from '../../backend/src/lib/fraud_signal';
import type {
  FraudSignalAction,
  FraudSignalCategory,
  FraudSignalSeverity,
} from '../../packages/agent-sdk/fraud_signal';

export interface PortalFraudSignalBanner {
  tone: 'success' | 'warning' | 'danger';
  title: string;
  detail: string;
}

export interface PortalFraudSignalRow {
  index: number;
  id: string;
  transactionId: string;
  category: FraudSignalCategory;
  severity: FraudSignalSeverity;
  confidencePct: number;
  effectiveAction: FraudSignalAction;
  escalated: boolean;
  providerScoreBps?: number;
  observedAt: string;
  durationMs: number;
}

export interface PortalFraudSignalFailureRow {
  index: number;
  reason: FraudSignalFailureReason;
  retryable: boolean;
  signalId?: string;
  summaryMessage: string;
  durationMs: number;
}

export interface PortalFraudSignalBatchView {
  traceId: string;
  batchStatus: PartialFailureBatchStatus;
  banner: PortalFraudSignalBanner;
  summary: FraudSignalBatchSummary;
  succeededRows: PortalFraudSignalRow[];
  failedRows: PortalFraudSignalFailureRow[];
  canRetryFailed: boolean;
  rawResult: FraudSignalBatchResult;
}

export interface PortalFraudSignalTelemetrySnapshot {
  logs: FraudSignalBatchLogEntry[];
  metrics: FraudSignalBatchMetric[];
  traces: FraudSignalBatchTraceSpan[];
}

function buildBanner(result: FraudSignalBatchResult): PortalFraudSignalBanner {
  const { succeededCount, failedCount, total, retryableFailedCount } = result.summary;
  if (result.status === 'succeeded') {
    return {
      tone: 'success',
      title: `All ${total} fraud signals evaluated`,
      detail: `Highest recommended action: ${result.summary.highestAction ?? 'none'}.`,
    };
  }
  if (result.status === 'partial_failure') {
    const retryNote =
      retryableFailedCount > 0
        ? `${retryableFailedCount} failed item(s) can be retried.`
        : 'Remaining failures require payload fixes before resubmission.';
    return {
      tone: 'warning',
      title: `Partial failure: ${succeededCount}/${total} signals evaluated`,
      detail: `${failedCount} item(s) failed without blocking valid signals. ${retryNote}`,
    };
  }
  return {
    tone: 'danger',
    title: `Batch failed: 0/${total} signals evaluated`,
    detail:
      retryableFailedCount > 0
        ? `${retryableFailedCount} transient failure(s) can be retried.`
        : 'All items failed validation or deduplication.',
  };
}

function toSuccessRow(item: FraudSignalItemSuccess): PortalFraudSignalRow {
  return {
    index: item.index,
    id: item.signal.id,
    transactionId: item.signal.transactionId,
    category: item.signal.category,
    severity: item.signal.severity,
    confidencePct: Number((item.signal.confidenceBps / 100).toFixed(2)),
    effectiveAction: item.effectiveAction,
    escalated: item.escalated,
    ...(item.providerScoreBps !== undefined ? { providerScoreBps: item.providerScoreBps } : {}),
    observedAt: item.signal.observedAt,
    durationMs: item.durationMs,
  };
}

function toFailureRow(item: FraudSignalItemFailure): PortalFraudSignalFailureRow {
  return {
    index: item.index,
    reason: item.reason,
    retryable: item.retryable,
    ...(item.signalId ? { signalId: item.signalId } : {}),
    summaryMessage: item.error ?? `Signal failed (${item.reason})`,
    durationMs: item.durationMs,
  };
}

export function buildPortalFraudSignalBatchView(
  result: FraudSignalBatchResult,
): PortalFraudSignalBatchView {
  return {
    traceId: result.traceId,
    batchStatus: result.status,
    banner: buildBanner(result),
    summary: result.summary,
    succeededRows: result.succeeded.map(toSuccessRow),
    failedRows: result.failed.map(toFailureRow),
    canRetryFailed: result.summary.retryableFailedCount > 0,
    rawResult: result,
  };
}

const ACTION_RANK: Readonly<Record<FraudSignalAction, number>> = {
  monitor: 0,
  review: 1,
  block: 2,
};

function mergeRetriedResult(
  previous: FraudSignalBatchResult,
  retryIndices: readonly number[],
  retried: FraudSignalBatchResult,
): FraudSignalBatchResult {
  const mergedOutcomes: FraudSignalItemOutcome[] = [...previous.outcomes];
  for (let i = 0; i < retryIndices.length; i += 1) {
    const originalIndex = retryIndices[i];
    const updated = retried.outcomes[i];
    if (updated) {
      mergedOutcomes[originalIndex] = { ...updated, index: originalIndex };
    }
  }

  const succeeded: FraudSignalItemSuccess[] = [];
  const failed: FraudSignalItemFailure[] = [];
  const actionCounts: Record<FraudSignalAction, number> = { monitor: 0, review: 0, block: 0 };
  const failureCountsByReason: Record<FraudSignalFailureReason, number> = {
    validation_failed: 0,
    duplicate_signal_id: 0,
    evaluator_error: 0,
    evaluator_timeout: 0,
  };
  let retryableFailedCount = 0;
  let highestAction: FraudSignalAction | null = null;

  for (const outcome of mergedOutcomes) {
    if (outcome.status === 'succeeded') {
      succeeded.push(outcome);
      actionCounts[outcome.effectiveAction] += 1;
      if (
        highestAction === null ||
        ACTION_RANK[outcome.effectiveAction] > ACTION_RANK[highestAction]
      ) {
        highestAction = outcome.effectiveAction;
      }
    } else {
      failed.push(outcome);
      failureCountsByReason[outcome.reason] += 1;
      if (outcome.retryable) retryableFailedCount += 1;
    }
  }

  const status: PartialFailureBatchStatus =
    failed.length === 0 ? 'succeeded' : succeeded.length === 0 ? 'failed' : 'partial_failure';

  return {
    traceId: retried.traceId,
    status,
    outcomes: mergedOutcomes,
    succeeded,
    failed,
    summary: {
      total: mergedOutcomes.length,
      succeededCount: succeeded.length,
      failedCount: failed.length,
      retryableFailedCount,
      nonRetryableFailedCount: failed.length - retryableFailedCount,
      actionCounts,
      highestAction,
      failureCountsByReason,
      totalDurationMs: previous.summary.totalDurationMs + retried.summary.totalDurationMs,
    },
  };
}

/**
 * Creates a stateful Developer Portal controller for running fraud signal
 * batches, selectively retrying transient failures, and inspecting telemetry.
 */
export function createPortalFraudSignalBatchController(
  options: EvaluateFraudSignalBatchOptions = {},
) {
  const logs: FraudSignalBatchLogEntry[] = [];
  const metrics: FraudSignalBatchMetric[] = [];
  const traces: FraudSignalBatchTraceSpan[] = [];

  const processor = new FraudSignalBatchProcessor({
    ...options,
    telemetry: {
      signalObserver: options.telemetry?.signalObserver,
      onLog: (entry) => {
        logs.push(entry);
        options.telemetry?.onLog?.(entry);
      },
      onMetric: (metric) => {
        metrics.push(metric);
        options.telemetry?.onMetric?.(metric);
      },
      onTrace: (span) => {
        traces.push(span);
        options.telemetry?.onTrace?.(span);
      },
    },
  });

  return {
    async evaluateBatch(
      rawSignals: readonly unknown[],
      overrides: EvaluateFraudSignalBatchOptions = {},
    ): Promise<PortalFraudSignalBatchView> {
      const result = await processor.evaluateBatch(rawSignals, overrides);
      return buildPortalFraudSignalBatchView(result);
    },

    async retryFailed(
      previousView: PortalFraudSignalBatchView,
      rawSignals: readonly unknown[],
      overrides: EvaluateFraudSignalBatchOptions = {},
    ): Promise<PortalFraudSignalBatchView> {
      const retryItems = extractRetryableFraudSignals(previousView.rawResult, rawSignals);
      if (retryItems.length === 0) {
        return previousView;
      }
      const retried = await processor.evaluateBatch(
        retryItems.map((item) => item.raw),
        overrides,
      );
      const merged = mergeRetriedResult(
        previousView.rawResult,
        retryItems.map((item) => item.index),
        retried,
      );
      return buildPortalFraudSignalBatchView(merged);
    },

    getMetrics(): FraudSignalProcessorMetrics {
      return processor.getMetrics();
    },

    getTelemetry(): PortalFraudSignalTelemetrySnapshot {
      return {
        logs: [...logs],
        metrics: [...metrics],
        traces: [...traces],
      };
    },
  };
}
