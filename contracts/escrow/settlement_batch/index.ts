/**
 * Escrow settlement batch coordinator with resumable chunk progress (#1738).
 *
 * Large escrow settlement batches are settled across numbered chunks so mobile
 * or background runners can crash, disconnect, and resume from the exact next
 * sequence number without re-settling completed items.
 */
import { createHash } from 'node:crypto';

export const DEFAULT_BATCH_RESUMABLE_TTL_SECONDS = 24 * 60 * 60;
export const MAX_BATCH_ITEMS = 1000;

export type SettlementBatchStatus = 'in_progress' | 'settled' | 'aborted';

export interface SettlementBatchItem {
  itemId: string;
  escrowId: string;
  beneficiaryId: string;
  amountMinor: number;
}

export interface SettlementChunkRecord {
  sequence: number;
  itemIds: string[];
  railReferences: Record<string, string>;
  committedAt: number;
}

export interface SettlementBatchRecord {
  batchId: string;
  tenantId: string;
  currency: string;
  items: SettlementBatchItem[];
  chunks: SettlementChunkRecord[];
  settledItemIds: string[];
  manifestDigest: string;
  status: SettlementBatchStatus;
  createdAt: number;
  updatedAt: number;
  resumableUntil: number;
  settledAt: number | null;
  version: number;
}

export interface SettlementBatchCheckpoint {
  batchId: string;
  tenantId: string;
  currency: string;
  status: SettlementBatchStatus;
  totalItems: number;
  settledItems: number;
  remainingItemIds: string[];
  nextSequence: number;
  percentComplete: number;
  manifestDigest: string;
  resumableUntil: number;
  version: number;
}

export type SettlementBatchErrorCode =
  | 'INVALID_BATCH'
  | 'BATCH_NOT_FOUND'
  | 'BATCH_CONFLICT'
  | 'BATCH_CLOSED'
  | 'BATCH_EXPIRED'
  | 'OUT_OF_ORDER'
  | 'CHUNK_CONFLICT'
  | 'DUPLICATE_ITEM'
  | 'UNKNOWN_ITEM'
  | 'BATCH_INCOMPLETE';

export const SETTLEMENT_BATCH_HTTP_STATUS: Record<SettlementBatchErrorCode, number> = {
  INVALID_BATCH: 422,
  BATCH_NOT_FOUND: 404,
  BATCH_CONFLICT: 409,
  BATCH_CLOSED: 409,
  BATCH_EXPIRED: 410,
  OUT_OF_ORDER: 409,
  CHUNK_CONFLICT: 409,
  DUPLICATE_ITEM: 409,
  UNKNOWN_ITEM: 422,
  BATCH_INCOMPLETE: 422,
};

export class SettlementBatchError extends Error {
  readonly code: SettlementBatchErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(
    code: SettlementBatchErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SettlementBatchError';
    this.code = code;
    this.status = SETTLEMENT_BATCH_HTTP_STATUS[code];
    this.details = details;
  }
}

export interface SettlementBatchEvents {
  emit(event: string, fields: Record<string, unknown>): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createSettlementBatchEvents(
  write: (line: string) => void = (line) => console.info(line),
): SettlementBatchEvents {
  const counters = new Map<string, number>();
  return {
    emit(event, fields) {
      counters.set(event, (counters.get(event) ?? 0) + 1);
      try {
        write(JSON.stringify({ service: 'escrow-settlement-batch', event, ...fields }));
      } catch {
        // Observability writes must never disrupt settlement batch progress.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

export interface SettlementBatchStore {
  load(batchId: string): Promise<SettlementBatchRecord | null>;
  save(record: SettlementBatchRecord, expectedVersion: number | null): Promise<void>;
}

function cloneBatch(record: SettlementBatchRecord): SettlementBatchRecord {
  return {
    ...record,
    items: record.items.map((item) => ({ ...item })),
    chunks: record.chunks.map((c) => ({
      ...c,
      itemIds: [...c.itemIds],
      railReferences: { ...c.railReferences },
    })),
    settledItemIds: [...record.settledItemIds],
  };
}

export class InMemorySettlementBatchStore implements SettlementBatchStore {
  private readonly records = new Map<string, SettlementBatchRecord>();

  async load(batchId: string): Promise<SettlementBatchRecord | null> {
    const rec = this.records.get(batchId);
    return rec ? cloneBatch(rec) : null;
  }

  async save(record: SettlementBatchRecord, expectedVersion: number | null): Promise<void> {
    const existing = this.records.get(record.batchId);
    if (expectedVersion === null) {
      if (existing) throw new SettlementBatchError('BATCH_CONFLICT', 'batch already exists');
    } else if (!existing || existing.version !== expectedVersion) {
      throw new SettlementBatchError('BATCH_CONFLICT', 'concurrent batch modification');
    }
    this.records.set(record.batchId, cloneBatch(record));
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY = /^[A-Z]{3,6}$/;

export function computeSettlementManifestDigest(
  batchId: string,
  tenantId: string,
  currency: string,
  items: readonly SettlementBatchItem[],
): string {
  const canonical = {
    batchId,
    tenantId,
    currency,
    items: items.map((i) => ({
      itemId: i.itemId,
      escrowId: i.escrowId,
      beneficiaryId: i.beneficiaryId,
      amountMinor: i.amountMinor,
    })),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function buildSettlementBatchCheckpoint(record: SettlementBatchRecord): SettlementBatchCheckpoint {
  const settledSet = new Set(record.settledItemIds);
  const remainingItemIds = record.items.map((i) => i.itemId).filter((id) => !settledSet.has(id));
  const totalItems = record.items.length;
  const settledItems = totalItems - remainingItemIds.length;
  const percentComplete = totalItems === 0 ? 100 : Math.floor((settledItems * 100) / totalItems);
  return {
    batchId: record.batchId,
    tenantId: record.tenantId,
    currency: record.currency,
    status: record.status,
    totalItems,
    settledItems,
    remainingItemIds,
    nextSequence: record.chunks.length + 1,
    percentComplete,
    manifestDigest: record.manifestDigest,
    resumableUntil: record.resumableUntil,
    version: record.version,
  };
}

export interface CreateSettlementBatchInput {
  batchId: string;
  tenantId: string;
  currency: string;
  items: readonly SettlementBatchItem[];
  resumableUntil?: number;
}

export interface CommitSettlementChunkInput {
  batchId: string;
  sequence: number;
  itemIds: readonly string[];
  railReferences: Readonly<Record<string, string>>;
}

export class SettlementBatchCoordinator {
  private readonly store: SettlementBatchStore;
  private readonly nowSeconds: () => number;
  readonly events: SettlementBatchEvents;

  constructor(options: {
    store?: SettlementBatchStore;
    nowSeconds?: () => number;
    events?: SettlementBatchEvents;
  } = {}) {
    this.store = options.store ?? new InMemorySettlementBatchStore();
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.events = options.events ?? createSettlementBatchEvents(() => {});
  }

  async createBatch(
    input: CreateSettlementBatchInput,
  ): Promise<{ checkpoint: SettlementBatchCheckpoint; resumed: boolean }> {
    if (!SAFE_ID.test(input.batchId) || !SAFE_ID.test(input.tenantId)) {
      throw new SettlementBatchError('INVALID_BATCH', 'batchId and tenantId must be valid identifiers');
    }
    const currency = input.currency.trim().toUpperCase();
    if (!CURRENCY.test(currency)) {
      throw new SettlementBatchError('INVALID_BATCH', 'currency must be a 3-6 letter code');
    }
    if (input.items.length === 0 || input.items.length > MAX_BATCH_ITEMS) {
      throw new SettlementBatchError('INVALID_BATCH', `batch must contain 1..${MAX_BATCH_ITEMS} items`);
    }

    const seenIds = new Set<string>();
    for (const item of input.items) {
      if (!SAFE_ID.test(item.itemId) || !SAFE_ID.test(item.escrowId) || !SAFE_ID.test(item.beneficiaryId)) {
        throw new SettlementBatchError('INVALID_BATCH', 'every batch item requires valid identifiers');
      }
      if (!Number.isSafeInteger(item.amountMinor) || item.amountMinor <= 0) {
        throw new SettlementBatchError('INVALID_BATCH', `item ${item.itemId} amountMinor must be positive`);
      }
      if (seenIds.has(item.itemId)) {
        throw new SettlementBatchError('INVALID_BATCH', `duplicate itemId "${item.itemId}" in batch`);
      }
      seenIds.add(item.itemId);
    }

    const manifestDigest = computeSettlementManifestDigest(input.batchId, input.tenantId, currency, input.items);
    const existing = await this.store.load(input.batchId);
    if (existing) {
      if (existing.tenantId !== input.tenantId || existing.manifestDigest !== manifestDigest) {
        throw new SettlementBatchError('BATCH_CONFLICT', 'batchId already exists with a different manifest');
      }
      const checkpoint = buildSettlementBatchCheckpoint(existing);
      this.events.emit('settlement_batch.resumed', {
        batchId: existing.batchId,
        tenantId: existing.tenantId,
        nextSequence: checkpoint.nextSequence,
      });
      return { checkpoint, resumed: true };
    }

    const now = this.nowSeconds();
    const resumableUntil = input.resumableUntil ?? now + DEFAULT_BATCH_RESUMABLE_TTL_SECONDS;
    if (!Number.isSafeInteger(resumableUntil) || resumableUntil <= now) {
      throw new SettlementBatchError('INVALID_BATCH', 'resumableUntil must be in the future');
    }

    const record: SettlementBatchRecord = {
      batchId: input.batchId,
      tenantId: input.tenantId,
      currency,
      items: input.items.map((i) => ({ ...i })),
      chunks: [],
      settledItemIds: [],
      manifestDigest,
      status: 'in_progress',
      createdAt: now,
      updatedAt: now,
      resumableUntil,
      settledAt: null,
      version: 1,
    };
    await this.store.save(record, null);
    const checkpoint = buildSettlementBatchCheckpoint(record);
    this.events.emit('settlement_batch.created', {
      batchId: record.batchId,
      tenantId: record.tenantId,
      totalItems: checkpoint.totalItems,
      manifestDigest,
    });
    return { checkpoint, resumed: false };
  }

  async commitChunk(
    input: CommitSettlementChunkInput,
  ): Promise<{ checkpoint: SettlementBatchCheckpoint; duplicate: boolean }> {
    if (!Number.isSafeInteger(input.sequence) || input.sequence < 1 || input.itemIds.length === 0) {
      throw new SettlementBatchError('INVALID_BATCH', 'sequence >= 1 and non-empty itemIds are required');
    }

    const record = await this.store.load(input.batchId);
    if (!record) {
      throw new SettlementBatchError('BATCH_NOT_FOUND', `batch ${input.batchId} not found`);
    }

    const canonicalIds = [...input.itemIds];
    const existingChunk = record.chunks[input.sequence - 1];
    if (existingChunk) {
      const sameIds =
        existingChunk.itemIds.length === canonicalIds.length &&
        existingChunk.itemIds.every((id, idx) => id === canonicalIds[idx]);
      const sameRefs = canonicalIds.every(
        (id) => existingChunk.railReferences[id] === input.railReferences[id],
      );
      if (sameIds && sameRefs) {
        const checkpoint = buildSettlementBatchCheckpoint(record);
        this.events.emit('settlement_batch.chunk_replayed', {
          batchId: record.batchId,
          sequence: input.sequence,
        });
        return { checkpoint, duplicate: true };
      }
      throw new SettlementBatchError(
        'CHUNK_CONFLICT',
        `chunk sequence ${input.sequence} already committed with different items or rail references`,
        { expectedSequence: record.chunks.length + 1, sequence: input.sequence },
      );
    }

    if (record.status !== 'in_progress') {
      throw new SettlementBatchError('BATCH_CLOSED', `batch ${record.batchId} is already ${record.status}`);
    }

    const now = this.nowSeconds();
    if (now > record.resumableUntil) {
      throw new SettlementBatchError('BATCH_EXPIRED', `batch ${record.batchId} resumable window expired`);
    }

    const expectedSequence = record.chunks.length + 1;
    if (input.sequence !== expectedSequence) {
      throw new SettlementBatchError(
        'OUT_OF_ORDER',
        `expected chunk sequence ${expectedSequence}, received ${input.sequence}`,
        { expectedSequence, receivedSequence: input.sequence },
      );
    }

    const knownItems = new Set(record.items.map((i) => i.itemId));
    const alreadySettled = new Set(record.settledItemIds);
    const seenInChunk = new Set<string>();
    const refs: Record<string, string> = {};

    for (const itemId of canonicalIds) {
      if (!knownItems.has(itemId)) {
        throw new SettlementBatchError('UNKNOWN_ITEM', `item "${itemId}" does not belong to batch ${record.batchId}`);
      }
      if (alreadySettled.has(itemId) || seenInChunk.has(itemId)) {
        throw new SettlementBatchError('DUPLICATE_ITEM', `item "${itemId}" is already settled`);
      }
      const ref = input.railReferences[itemId]?.trim();
      if (!ref || !SAFE_ID.test(ref)) {
        throw new SettlementBatchError('INVALID_BATCH', `missing valid railReference for item "${itemId}"`);
      }
      seenInChunk.add(itemId);
      refs[itemId] = ref;
    }

    const updated: SettlementBatchRecord = {
      ...record,
      chunks: [
        ...record.chunks,
        {
          sequence: input.sequence,
          itemIds: canonicalIds,
          railReferences: refs,
          committedAt: now,
        },
      ],
      settledItemIds: [...record.settledItemIds, ...canonicalIds],
      updatedAt: now,
      version: record.version + 1,
    };
    await this.store.save(updated, record.version);
    const checkpoint = buildSettlementBatchCheckpoint(updated);
    this.events.emit('settlement_batch.chunk_committed', {
      batchId: updated.batchId,
      sequence: input.sequence,
      settledItems: checkpoint.settledItems,
      totalItems: checkpoint.totalItems,
      percentComplete: checkpoint.percentComplete,
    });
    return { checkpoint, duplicate: false };
  }

  async finalize(batchId: string): Promise<{ checkpoint: SettlementBatchCheckpoint; duplicate: boolean }> {
    const record = await this.store.load(batchId);
    if (!record) {
      throw new SettlementBatchError('BATCH_NOT_FOUND', `batch ${batchId} not found`);
    }
    if (record.status === 'settled') {
      return { checkpoint: buildSettlementBatchCheckpoint(record), duplicate: true };
    }
    if (record.status !== 'in_progress') {
      throw new SettlementBatchError('BATCH_CLOSED', `batch ${batchId} is ${record.status}`);
    }
    const now = this.nowSeconds();
    if (now > record.resumableUntil) {
      throw new SettlementBatchError('BATCH_EXPIRED', `batch ${batchId} resumable window expired`);
    }
    const checkpoint = buildSettlementBatchCheckpoint(record);
    if (checkpoint.remainingItemIds.length > 0) {
      throw new SettlementBatchError(
        'BATCH_INCOMPLETE',
        `cannot finalize batch ${batchId}: ${checkpoint.remainingItemIds.length} items remaining`,
        { remainingItemIds: checkpoint.remainingItemIds, nextSequence: checkpoint.nextSequence },
      );
    }

    const updated: SettlementBatchRecord = {
      ...record,
      status: 'settled',
      settledAt: now,
      updatedAt: now,
      version: record.version + 1,
    };
    await this.store.save(updated, record.version);
    const finalCheckpoint = buildSettlementBatchCheckpoint(updated);
    this.events.emit('settlement_batch.settled', {
      batchId: updated.batchId,
      totalItems: finalCheckpoint.totalItems,
      chunks: updated.chunks.length,
    });
    return { checkpoint: finalCheckpoint, duplicate: false };
  }

  async getCheckpoint(batchId: string): Promise<SettlementBatchCheckpoint> {
    const record = await this.store.load(batchId);
    if (!record) {
      throw new SettlementBatchError('BATCH_NOT_FOUND', `batch ${batchId} not found`);
    }
    return buildSettlementBatchCheckpoint(record);
  }
}
