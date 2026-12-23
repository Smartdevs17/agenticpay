/**
 * Settlement Batch Validation Middleware & Partial-Failure Policy (#1715).
 *
 * Validates inbound settlement batch payloads, deduplicates item IDs,
 * classifies item-level validation errors without aborting valid items,
 * and enforces batch failure-ratio circuit thresholds.
 */

export interface SettlementBatchItem {
  readonly itemId: string;
  readonly tenantId: string;
  readonly destination: string;
  readonly currency: string;
  readonly amountMinor: number;
  readonly reference?: string;
}

export interface SettlementBatchRequest {
  readonly batchId: string;
  readonly tenantId: string;
  readonly items: readonly SettlementBatchItem[];
  readonly maxFailureRatio?: number; // 0..1
}

export interface RejectedBatchItem {
  readonly itemId: string;
  readonly reason: string;
  readonly retryable: boolean;
}

export interface PartitionedSettlementBatch {
  readonly batchId: string;
  readonly tenantId: string;
  readonly accepted: readonly SettlementBatchItem[];
  readonly rejected: readonly RejectedBatchItem[];
  readonly maxFailureRatio: number;
}

export function partitionSettlementBatch(req: SettlementBatchRequest): PartitionedSettlementBatch {
  if (!req.batchId || !req.batchId.trim()) {
    throw new Error('batchId is required');
  }
  if (!req.tenantId || !req.tenantId.trim()) {
    throw new Error('tenantId is required');
  }
  if (!req.items.length) {
    throw new Error('Settlement batch must contain at least one item');
  }
  const maxFailureRatio = req.maxFailureRatio ?? 0.5;
  if (!Number.isFinite(maxFailureRatio) || maxFailureRatio < 0 || maxFailureRatio > 1) {
    throw new Error('maxFailureRatio must be between 0 and 1');
  }

  const seenIds = new Set<string>();
  const accepted: SettlementBatchItem[] = [];
  const rejected: RejectedBatchItem[] = [];

  for (const item of req.items) {
    if (!item.itemId || !item.itemId.trim()) {
      rejected.push({ itemId: 'unknown', reason: 'itemId is required', retryable: false });
      continue;
    }
    if (seenIds.has(item.itemId)) {
      rejected.push({ itemId: item.itemId, reason: 'duplicate itemId in batch', retryable: false });
      continue;
    }
    seenIds.add(item.itemId);

    if (item.tenantId !== req.tenantId) {
      rejected.push({ itemId: item.itemId, reason: 'cross-tenant item rejected', retryable: false });
      continue;
    }
    if (!item.destination || !item.destination.trim()) {
      rejected.push({ itemId: item.itemId, reason: 'destination is required', retryable: false });
      continue;
    }
    if (!/^[A-Z]{3,5}$/.test(item.currency.trim().toUpperCase())) {
      rejected.push({ itemId: item.itemId, reason: 'invalid currency code', retryable: false });
      continue;
    }
    if (!Number.isInteger(item.amountMinor) || item.amountMinor <= 0) {
      rejected.push({ itemId: item.itemId, reason: 'amountMinor must be a positive integer', retryable: false });
      continue;
    }

    accepted.push({
      ...item,
      currency: item.currency.trim().toUpperCase(),
    });
  }

  return {
    batchId: req.batchId,
    tenantId: req.tenantId,
    accepted,
    rejected,
    maxFailureRatio,
  };
}
