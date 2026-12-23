/**
 * Settlement Batch Worker with Partial-Failure Semantics & Circuit-Breaking (#1715).
 */

import {
  partitionSettlementBatch,
  type RejectedBatchItem,
  type SettlementBatchItem,
  type SettlementBatchRequest,
} from '../../../backend/src/middleware/settlement_batch/index';

export type SettlementBatchStatus = 'completed' | 'partial_success' | 'halted_by_circuit' | 'failed';

export interface SettlementPayoutExecutor {
  settleItem(item: SettlementBatchItem): Promise<{ txHash: string }>;
}

export interface SettledBatchItem {
  readonly itemId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly txHash: string;
  readonly settledAtMs: number;
}

export interface SettlementBatchSummary {
  readonly batchId: string;
  readonly tenantId: string;
  readonly status: SettlementBatchStatus;
  readonly totalItems: number;
  readonly settledItems: readonly SettledBatchItem[];
  readonly failedItems: readonly RejectedBatchItem[];
  readonly skippedItems: readonly string[];
  readonly settledTotalMinor: number;
  readonly failedTotalMinor: number;
  readonly failureRatio: number;
}

export interface SettlementBatchTelemetry {
  readonly type: 'settlement_batch.completed' | 'settlement_batch.partial' | 'settlement_batch.circuit_open';
  readonly batchId: string;
  readonly tenantId: string;
  readonly settledCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
}

function isRetryableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return msg.includes('timeout') || msg.includes('503') || msg.includes('429') || msg.includes('temporary');
}

export async function runSettlementBatchJob(
  req: SettlementBatchRequest,
  executor: SettlementPayoutExecutor,
  options: {
    clock?: () => number;
    minSamplesForCircuit?: number;
    onTelemetry?: (event: SettlementBatchTelemetry) => void;
  } = {},
): Promise<SettlementBatchSummary> {
  const clock = options.clock ?? (() => Date.now());
  const minSamplesForCircuit = options.minSamplesForCircuit ?? 2;
  const part = partitionSettlementBatch(req);

  const settledItems: SettledBatchItem[] = [];
  const failedItems: RejectedBatchItem[] = [...part.rejected];
  const skippedItems: string[] = [];
  let failedTotalMinor = 0;
  let circuitHalted = false;

  for (let i = 0; i < part.accepted.length; i += 1) {
    const item = part.accepted[i];
    if (circuitHalted) {
      skippedItems.push(item.itemId);
      failedTotalMinor += item.amountMinor;
      continue;
    }

    try {
      const { txHash } = await executor.settleItem(item);
      settledItems.push({
        itemId: item.itemId,
        amountMinor: item.amountMinor,
        currency: item.currency,
        txHash,
        settledAtMs: clock(),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failedItems.push({
        itemId: item.itemId,
        reason,
        retryable: isRetryableError(err),
      });
      failedTotalMinor += item.amountMinor;

      const attempted = i + 1;
      const execFailures = attempted - settledItems.length;
      if (attempted >= minSamplesForCircuit && execFailures / attempted > part.maxFailureRatio) {
        circuitHalted = true;
      }
    }
  }

  const settledTotalMinor = settledItems.reduce((sum, s) => sum + s.amountMinor, 0);
  const totalItems = req.items.length;
  const failureRatio = totalItems > 0 ? (failedItems.length + skippedItems.length) / totalItems : 0;

  let status: SettlementBatchStatus;
  if (circuitHalted) {
    status = 'halted_by_circuit';
  } else if (failedItems.length === 0) {
    status = 'completed';
  } else if (settledItems.length > 0) {
    status = 'partial_success';
  } else {
    status = 'failed';
  }

  const type =
    status === 'halted_by_circuit'
      ? 'settlement_batch.circuit_open'
      : status === 'completed'
        ? 'settlement_batch.completed'
        : 'settlement_batch.partial';

  options.onTelemetry?.({
    type,
    batchId: req.batchId,
    tenantId: req.tenantId,
    settledCount: settledItems.length,
    failedCount: failedItems.length,
    skippedCount: skippedItems.length,
  });

  return {
    batchId: req.batchId,
    tenantId: req.tenantId,
    status,
    totalItems,
    settledItems,
    failedItems,
    skippedItems,
    settledTotalMinor,
    failedTotalMinor,
    failureRatio: Math.round(failureRatio * 10_000) / 10_000,
  };
}
