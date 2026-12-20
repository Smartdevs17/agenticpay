/**
 * Mobile resumable settlement batch feature controller (#1738).
 *
 * Allows the mobile client to drive chunked escrow settlement batches across
 * app restarts or flaky mobile networks by persisting the last confirmed
 * `SettlementBatchCheckpoint`, synchronizing with the backend coordinator, and
 * resuming strictly from `checkpoint.remainingItemIds` and `checkpoint.nextSequence`.
 */
import {
  SettlementBatchCoordinator,
  type CreateSettlementBatchInput,
  type SettlementBatchCheckpoint,
} from '../../../contracts/escrow/settlement_batch/index.js';

export interface MobileCheckpointStorage {
  get(batchId: string): Promise<SettlementBatchCheckpoint | null>;
  set(batchId: string, checkpoint: SettlementBatchCheckpoint): Promise<void>;
  delete(batchId: string): Promise<void>;
}

export class InMemoryMobileCheckpointStorage implements MobileCheckpointStorage {
  private readonly store = new Map<string, SettlementBatchCheckpoint>();

  async get(batchId: string): Promise<SettlementBatchCheckpoint | null> {
    const cp = this.store.get(batchId);
    return cp ? { ...cp, remainingItemIds: [...cp.remainingItemIds] } : null;
  }

  async set(batchId: string, checkpoint: SettlementBatchCheckpoint): Promise<void> {
    this.store.set(batchId, { ...checkpoint, remainingItemIds: [...checkpoint.remainingItemIds] });
  }

  async delete(batchId: string): Promise<void> {
    this.store.delete(batchId);
  }
}

export interface MobileBatchProgressView {
  batchId: string;
  status: SettlementBatchCheckpoint['status'];
  settledItems: number;
  totalItems: number;
  remainingCount: number;
  percentComplete: number;
  nextSequence: number;
  canResume: boolean;
  isExpired: boolean;
}

export interface MobileSettlementBatchOptions {
  coordinator: SettlementBatchCoordinator;
  storage?: MobileCheckpointStorage;
  chunkSize?: number;
  nowSeconds?: () => number;
  onEvent?: (event: string, fields: Record<string, unknown>) => void;
}

export function toMobileBatchProgressView(
  checkpoint: SettlementBatchCheckpoint,
  nowSeconds: number,
): MobileBatchProgressView {
  const isExpired = checkpoint.status === 'in_progress' && nowSeconds > checkpoint.resumableUntil;
  return {
    batchId: checkpoint.batchId,
    status: checkpoint.status,
    settledItems: checkpoint.settledItems,
    totalItems: checkpoint.totalItems,
    remainingCount: checkpoint.remainingItemIds.length,
    percentComplete: checkpoint.percentComplete,
    nextSequence: checkpoint.nextSequence,
    canResume: checkpoint.status === 'in_progress' && !isExpired,
    isExpired,
  };
}

export class MobileSettlementBatchController {
  private readonly coordinator: SettlementBatchCoordinator;
  readonly storage: MobileCheckpointStorage;
  private readonly chunkSize: number;
  private readonly nowSeconds: () => number;
  private readonly onEvent?: (event: string, fields: Record<string, unknown>) => void;

  constructor(options: MobileSettlementBatchOptions) {
    this.coordinator = options.coordinator;
    this.storage = options.storage ?? new InMemoryMobileCheckpointStorage();
    this.chunkSize = Math.max(1, options.chunkSize ?? 50);
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.onEvent = options.onEvent;
  }

  private emit(event: string, fields: Record<string, unknown>): void {
    try {
      this.onEvent?.(event, fields);
    } catch {
      // UI telemetry hooks must never fail batch settlement.
    }
  }

  async openOrResume(input: CreateSettlementBatchInput): Promise<MobileBatchProgressView> {
    const { checkpoint, resumed } = await this.coordinator.createBatch(input);
    await this.storage.set(checkpoint.batchId, checkpoint);
    this.emit(resumed ? 'mobile_settlement_batch.resumed' : 'mobile_settlement_batch.opened', {
      batchId: checkpoint.batchId,
      nextSequence: checkpoint.nextSequence,
      remaining: checkpoint.remainingItemIds.length,
    });
    return toMobileBatchProgressView(checkpoint, this.nowSeconds());
  }

  /**
   * Synchronizes with the authoritative remote checkpoint and submits remaining
   * items in chunks using `executeChunk`. If `executeChunk` throws mid-batch
   * (e.g. network drop), the last confirmed checkpoint remains persisted so a
   * subsequent `resumeRemaining` call picks up seamlessly at `nextSequence`.
   */
  async resumeRemaining(
    batchId: string,
    executeChunk: (itemIds: readonly string[], sequence: number) => Promise<Record<string, string>>,
  ): Promise<MobileBatchProgressView> {
    let checkpoint = await this.coordinator.getCheckpoint(batchId);
    await this.storage.set(batchId, checkpoint);

    while (checkpoint.status === 'in_progress' && checkpoint.remainingItemIds.length > 0) {
      const slice = checkpoint.remainingItemIds.slice(0, this.chunkSize);
      const sequence = checkpoint.nextSequence;
      const railReferences = await executeChunk(slice, sequence);
      const committed = await this.coordinator.commitChunk({
        batchId,
        sequence,
        itemIds: slice,
        railReferences,
      });
      checkpoint = committed.checkpoint;
      await this.storage.set(batchId, checkpoint);
      this.emit('mobile_settlement_batch.chunk_synced', {
        batchId,
        sequence,
        percentComplete: checkpoint.percentComplete,
      });
    }

    if (checkpoint.status === 'in_progress' && checkpoint.remainingItemIds.length === 0) {
      const finalized = await this.coordinator.finalize(batchId);
      checkpoint = finalized.checkpoint;
      await this.storage.set(batchId, checkpoint);
      this.emit('mobile_settlement_batch.settled', {
        batchId,
        totalItems: checkpoint.totalItems,
      });
    }

    return toMobileBatchProgressView(checkpoint, this.nowSeconds());
  }

  async getCachedProgress(batchId: string): Promise<MobileBatchProgressView | null> {
    const cached = await this.storage.get(batchId);
    return cached ? toMobileBatchProgressView(cached, this.nowSeconds()) : null;
  }
}
