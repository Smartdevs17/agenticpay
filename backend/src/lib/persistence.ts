/**
 * Ledger Persistence Boundary Module — Issue #1630.
 *
 * Isolates all ledger-write storage concerns (transactionality, idempotency,
 * retryable serialization conflicts, monotonic sequencing, and telemetry) behind
 * a single typed persistence boundary so domain services (`services/ledger.ts`,
 * `services/ledger_write.ts`) never couple directly to ORM or driver details.
 */
import { createHash, randomUUID } from 'node:crypto';
import { logger } from '../utils/logger.js';
import type { LedgerDirection, LedgerEntry, LedgerStore } from '../services/ledger_write.js';

export type PersistenceErrorCode =
  | 'CONFLICT'
  | 'DUPLICATE_IDEMPOTENCY_KEY'
  | 'SERIALIZATION_FAILURE'
  | 'TIMEOUT'
  | 'UNAVAILABLE'
  | 'INVARIANT_VIOLATION';

export class PersistenceError extends Error {
  readonly code: PersistenceErrorCode;
  readonly retryable: boolean;
  readonly existingRecordId?: string;
  readonly cause?: unknown;

  constructor(
    code: PersistenceErrorCode,
    message: string,
    options: {
      retryable?: boolean;
      existingRecordId?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message);
    this.name = 'PersistenceError';
    this.code = code;
    this.retryable =
      options.retryable ?? (code === 'SERIALIZATION_FAILURE' || code === 'TIMEOUT' || code === 'UNAVAILABLE');
    this.existingRecordId = options.existingRecordId;
    this.cause = options.cause;
  }
}

export interface PersistedLedgerRecord {
  readonly entryId: string;
  readonly sequence: number;
  readonly tenantId: string;
  readonly accountId: string;
  readonly direction: LedgerDirection;
  /** Positive integer amount in currency minor units, encoded as decimal string. */
  readonly amountMinor: string;
  readonly currency: string;
  readonly reference: string;
  readonly idempotencyKey: string;
  readonly principalId: string;
  readonly payloadDigest: string;
  readonly writtenAt: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface LedgerRecordDraft {
  readonly entryId?: string;
  readonly tenantId: string;
  readonly accountId: string;
  readonly direction: LedgerDirection;
  readonly amountMinor: string;
  readonly currency: string;
  readonly reference: string;
  readonly idempotencyKey: string;
  readonly principalId: string;
  readonly payloadDigest: string;
  readonly writtenAt?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface LedgerQueryFilter {
  readonly tenantId: string;
  readonly accountId?: string;
  readonly currency?: string;
  readonly direction?: LedgerDirection;
  readonly afterSequence?: number;
  readonly limit?: number;
}

export interface PersistResult {
  readonly record: PersistedLedgerRecord;
  readonly idempotent: boolean;
}

export interface PersistBatchResult {
  readonly records: readonly PersistedLedgerRecord[];
  readonly idempotent: boolean;
}

export interface PersistenceHealthStatus {
  readonly ok: boolean;
  readonly adapter: string;
  readonly latencyMs: number;
  readonly details?: string;
}

/**
 * Transactional handle exposed to `LedgerPersistenceBoundary` operations.
 * Implementations must guarantee all mutations performed on this handle either
 * commit atomically or roll back completely when the callback throws.
 */
export interface LedgerTransactionContext {
  findByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<PersistedLedgerRecord | null>;
  findByEntryId(entryId: string): Promise<PersistedLedgerRecord | null>;
  appendRecord(draft: LedgerRecordDraft): Promise<PersistedLedgerRecord>;
  listRecords(filter: LedgerQueryFilter): Promise<readonly PersistedLedgerRecord[]>;
}

export interface LedgerPersistenceAdapter {
  readonly name: string;
  withTransaction<T>(fn: (tx: LedgerTransactionContext) => Promise<T>): Promise<T>;
  healthCheck(): Promise<{ ok: boolean; details?: string }>;
}

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

export type PersistenceEventName =
  | 'persistence.tx_begin'
  | 'persistence.tx_commit'
  | 'persistence.tx_rollback'
  | 'persistence.tx_retry'
  | 'persistence.entry_appended'
  | 'persistence.idempotency_hit'
  | 'persistence.error';

export interface PersistenceTelemetryEvent {
  readonly name: PersistenceEventName;
  readonly adapter: string;
  readonly operation: string;
  readonly correlationId?: string;
  readonly tenantId?: string;
  readonly entryId?: string;
  readonly attempt?: number;
  readonly durationMs?: number;
  readonly errorCode?: PersistenceErrorCode;
}

export type PersistenceTelemetrySink = (event: PersistenceTelemetryEvent) => void;

const defaultTelemetrySink: PersistenceTelemetrySink = (event) => {
  const isWarning =
    event.name === 'persistence.tx_rollback' ||
    event.name === 'persistence.tx_retry' ||
    event.name === 'persistence.error';
  const log = isWarning ? logger.warn : logger.info;
  log(JSON.stringify({ service: 'ledger-persistence', ...event }));
};

// ---------------------------------------------------------------------------
// Boundary Options & Implementation
// ---------------------------------------------------------------------------

export interface LedgerPersistenceBoundaryOptions {
  readonly adapter: LedgerPersistenceAdapter;
  readonly maxRetries?: number;
  readonly baseBackoffMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onEvent?: PersistenceTelemetrySink;
}

export interface PersistenceCallContext {
  readonly correlationId?: string;
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_BACKOFF_MS = 25;
const DEFAULT_QUERY_LIMIT = 100;
const MAX_QUERY_LIMIT = 500;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeError(error: unknown): PersistenceError {
  if (error instanceof PersistenceError) return error;
  const message = error instanceof Error ? error.message : 'Unexpected persistence failure';
  return new PersistenceError('UNAVAILABLE', message, { retryable: false, cause: error });
}

/**
 * Canonical persistence boundary for all ledger write and read operations.
 * Enforces idempotency, bounded retries on transient conflicts, and uniform
 * structured telemetry across any backing adapter.
 */
export class LedgerPersistenceBoundary {
  private readonly adapter: LedgerPersistenceAdapter;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly sink: PersistenceTelemetrySink;
  private readonly counters = new Map<string, number>();

  constructor(options: LedgerPersistenceBoundaryOptions) {
    this.adapter = options.adapter;
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.baseBackoffMs = Math.max(0, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.sink = options.onEvent ?? defaultTelemetrySink;
  }

  /**
   * Persist a single ledger entry atomically.
   * Re-sending with the same `(tenantId, idempotencyKey)` and identical
   * `payloadDigest` returns the existing record with `idempotent: true`.
   * Re-sending with a different `payloadDigest` throws `DUPLICATE_IDEMPOTENCY_KEY`.
   */
  async persistEntry(
    draft: LedgerRecordDraft,
    context: PersistenceCallContext = {},
  ): Promise<PersistResult> {
    return this.executeWithRetry('persistEntry', draft.tenantId, context, async (tx) => {
      const existing = await tx.findByIdempotencyKey(draft.tenantId, draft.idempotencyKey);
      if (existing) {
        if (existing.payloadDigest !== draft.payloadDigest) {
          throw new PersistenceError(
            'DUPLICATE_IDEMPOTENCY_KEY',
            'Idempotency key was already used for a different ledger payload',
            { retryable: false, existingRecordId: existing.entryId },
          );
        }
        this.emit({
          name: 'persistence.idempotency_hit',
          adapter: this.adapter.name,
          operation: 'persistEntry',
          correlationId: context.correlationId,
          tenantId: draft.tenantId,
          entryId: existing.entryId,
        });
        return { record: existing, idempotent: true };
      }

      const record = await tx.appendRecord({
        ...draft,
        entryId: draft.entryId ?? randomUUID(),
        writtenAt: draft.writtenAt ?? new Date(this.now()).toISOString(),
      });
      this.emit({
        name: 'persistence.entry_appended',
        adapter: this.adapter.name,
        operation: 'persistEntry',
        correlationId: context.correlationId,
        tenantId: record.tenantId,
        entryId: record.entryId,
      });
      return { record, idempotent: false };
    });
  }

  /**
   * Persist multiple ledger entries in a single atomic transaction (e.g.
   * double-entry debit/credit transfers). Either every entry commits or none
   * of them are persisted.
   */
  async persistBatch(
    drafts: readonly LedgerRecordDraft[],
    context: PersistenceCallContext = {},
  ): Promise<PersistBatchResult> {
    if (drafts.length === 0) {
      throw new PersistenceError('INVARIANT_VIOLATION', 'Ledger batch must contain at least one draft', {
        retryable: false,
      });
    }

    const tenantId = drafts[0].tenantId;
    const seenKeys = new Set<string>();
    for (const draft of drafts) {
      if (draft.tenantId !== tenantId) {
        throw new PersistenceError(
          'INVARIANT_VIOLATION',
          'All entries in a single persistence batch must belong to the same tenant',
          { retryable: false },
        );
      }
      if (seenKeys.has(draft.idempotencyKey)) {
        throw new PersistenceError(
          'INVARIANT_VIOLATION',
          `Duplicate idempotencyKey "${draft.idempotencyKey}" within the same batch`,
          { retryable: false },
        );
      }
      seenKeys.add(draft.idempotencyKey);
    }

    return this.executeWithRetry('persistBatch', tenantId, context, async (tx) => {
      const existingRecords: (PersistedLedgerRecord | null)[] = [];
      for (const draft of drafts) {
        existingRecords.push(await tx.findByIdempotencyKey(draft.tenantId, draft.idempotencyKey));
      }

      const foundCount = existingRecords.filter((item) => item !== null).length;
      if (foundCount > 0) {
        if (foundCount !== drafts.length) {
          throw new PersistenceError(
            'DUPLICATE_IDEMPOTENCY_KEY',
            'Batch partially collides with previously persisted idempotency keys',
            { retryable: false },
          );
        }
        const resolved = existingRecords as PersistedLedgerRecord[];
        for (let i = 0; i < drafts.length; i += 1) {
          if (resolved[i].payloadDigest !== drafts[i].payloadDigest) {
            throw new PersistenceError(
              'DUPLICATE_IDEMPOTENCY_KEY',
              'Batch idempotency key was already used for a different payload',
              { retryable: false, existingRecordId: resolved[i].entryId },
            );
          }
        }
        this.emit({
          name: 'persistence.idempotency_hit',
          adapter: this.adapter.name,
          operation: 'persistBatch',
          correlationId: context.correlationId,
          tenantId,
          entryId: resolved[0].entryId,
        });
        return { records: resolved, idempotent: true };
      }

      const timestamp = new Date(this.now()).toISOString();
      const committed: PersistedLedgerRecord[] = [];
      for (const draft of drafts) {
        const record = await tx.appendRecord({
          ...draft,
          entryId: draft.entryId ?? randomUUID(),
          writtenAt: draft.writtenAt ?? timestamp,
        });
        committed.push(record);
        this.emit({
          name: 'persistence.entry_appended',
          adapter: this.adapter.name,
          operation: 'persistBatch',
          correlationId: context.correlationId,
          tenantId: record.tenantId,
          entryId: record.entryId,
        });
      }
      return { records: committed, idempotent: false };
    });
  }

  async findByEntryId(
    entryId: string,
    context: PersistenceCallContext = {},
  ): Promise<PersistedLedgerRecord | null> {
    return this.executeWithRetry('findByEntryId', undefined, context, (tx) => tx.findByEntryId(entryId));
  }

  async queryEntries(
    filter: LedgerQueryFilter,
    context: PersistenceCallContext = {},
  ): Promise<readonly PersistedLedgerRecord[]> {
    const clampedLimit = Math.min(Math.max(1, filter.limit ?? DEFAULT_QUERY_LIMIT), MAX_QUERY_LIMIT);
    return this.executeWithRetry('queryEntries', filter.tenantId, context, (tx) =>
      tx.listRecords({ ...filter, limit: clampedLimit }),
    );
  }

  async healthCheck(): Promise<PersistenceHealthStatus> {
    const started = this.now();
    try {
      const result = await this.adapter.healthCheck();
      return {
        ok: result.ok,
        adapter: this.adapter.name,
        latencyMs: Math.max(0, this.now() - started),
        details: result.details,
      };
    } catch (error) {
      return {
        ok: false,
        adapter: this.adapter.name,
        latencyMs: Math.max(0, this.now() - started),
        details: error instanceof Error ? error.message : 'Health check failed',
      };
    }
  }

  metrics(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.counters);
  }

  private async executeWithRetry<T>(
    operation: string,
    tenantId: string | undefined,
    context: PersistenceCallContext,
    fn: (tx: LedgerTransactionContext) => Promise<T>,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      attempt += 1;
      const started = this.now();
      this.emit({
        name: 'persistence.tx_begin',
        adapter: this.adapter.name,
        operation,
        correlationId: context.correlationId,
        tenantId,
        attempt,
      });

      try {
        const result = await this.adapter.withTransaction(fn);
        this.emit({
          name: 'persistence.tx_commit',
          adapter: this.adapter.name,
          operation,
          correlationId: context.correlationId,
          tenantId,
          attempt,
          durationMs: Math.max(0, this.now() - started),
        });
        return result;
      } catch (rawError) {
        const error = normalizeError(rawError);
        this.emit({
          name: 'persistence.tx_rollback',
          adapter: this.adapter.name,
          operation,
          correlationId: context.correlationId,
          tenantId,
          attempt,
          durationMs: Math.max(0, this.now() - started),
          errorCode: error.code,
        });

        if (error.retryable && attempt <= this.maxRetries) {
          this.emit({
            name: 'persistence.tx_retry',
            adapter: this.adapter.name,
            operation,
            correlationId: context.correlationId,
            tenantId,
            attempt,
            errorCode: error.code,
          });
          const backoffMs = this.baseBackoffMs * Math.pow(2, attempt - 1);
          if (backoffMs > 0) await this.sleep(backoffMs);
          continue;
        }

        this.emit({
          name: 'persistence.error',
          adapter: this.adapter.name,
          operation,
          correlationId: context.correlationId,
          tenantId,
          attempt,
          errorCode: error.code,
        });
        throw error;
      }
    }
  }

  private emit(event: PersistenceTelemetryEvent): void {
    const key = event.errorCode ? `${event.name}.${event.errorCode}` : event.name;
    this.counters.set(key, (this.counters.get(key) ?? 0) + 1);
    try {
      this.sink(event);
    } catch {
      // Telemetry failures must never abort a ledger write.
    }
  }
}

// ---------------------------------------------------------------------------
// In-Memory Transactional Adapter
// ---------------------------------------------------------------------------

/**
 * Process-local transactional persistence adapter with full snapshot rollback.
 * Suitable for unit/integration tests and single-process local development.
 */
export class InMemoryLedgerPersistenceAdapter implements LedgerPersistenceAdapter {
  readonly name = 'in-memory';
  private records: PersistedLedgerRecord[] = [];
  private byEntryId = new Map<string, PersistedLedgerRecord>();
  private byIdempotencyKey = new Map<string, PersistedLedgerRecord>();
  private nextSequence = 1;

  async withTransaction<T>(fn: (tx: LedgerTransactionContext) => Promise<T>): Promise<T> {
    const stagedRecords = [...this.records];
    const stagedByEntryId = new Map(this.byEntryId);
    const stagedByKey = new Map(this.byIdempotencyKey);
    let stagedSequence = this.nextSequence;

    const tx: LedgerTransactionContext = {
      findByIdempotencyKey: async (tenantId, idempotencyKey) => {
        return stagedByKey.get(`${tenantId}\0${idempotencyKey}`) ?? null;
      },
      findByEntryId: async (entryId) => {
        return stagedByEntryId.get(entryId) ?? null;
      },
      appendRecord: async (draft) => {
        const compositeKey = `${draft.tenantId}\0${draft.idempotencyKey}`;
        const existing = stagedByKey.get(compositeKey);
        if (existing) {
          throw new PersistenceError(
            'DUPLICATE_IDEMPOTENCY_KEY',
            'Idempotency key already exists in transaction',
            { retryable: false, existingRecordId: existing.entryId },
          );
        }
        const entryId = draft.entryId ?? randomUUID();
        if (stagedByEntryId.has(entryId)) {
          throw new PersistenceError('CONFLICT', `Ledger entryId "${entryId}" already exists`, {
            retryable: false,
            existingRecordId: entryId,
          });
        }
        const record: PersistedLedgerRecord = Object.freeze({
          entryId,
          sequence: stagedSequence,
          tenantId: draft.tenantId,
          accountId: draft.accountId,
          direction: draft.direction,
          amountMinor: draft.amountMinor,
          currency: draft.currency,
          reference: draft.reference,
          idempotencyKey: draft.idempotencyKey,
          principalId: draft.principalId,
          payloadDigest: draft.payloadDigest,
          writtenAt: draft.writtenAt ?? new Date().toISOString(),
          ...(draft.metadata ? { metadata: Object.freeze({ ...draft.metadata }) } : {}),
        });
        stagedSequence += 1;
        stagedRecords.push(record);
        stagedByEntryId.set(record.entryId, record);
        stagedByKey.set(compositeKey, record);
        return record;
      },
      listRecords: async (filter) => {
        const filtered = stagedRecords.filter((rec) => {
          if (rec.tenantId !== filter.tenantId) return false;
          if (filter.accountId !== undefined && rec.accountId !== filter.accountId) return false;
          if (filter.currency !== undefined && rec.currency !== filter.currency) return false;
          if (filter.direction !== undefined && rec.direction !== filter.direction) return false;
          if (filter.afterSequence !== undefined && rec.sequence <= filter.afterSequence) return false;
          return true;
        });
        const limit = filter.limit ?? DEFAULT_QUERY_LIMIT;
        return filtered.slice(0, limit);
      },
    };

    const result = await fn(tx);
    // Commit staged state only after the transaction callback resolves cleanly.
    this.records = stagedRecords;
    this.byEntryId = stagedByEntryId;
    this.byIdempotencyKey = stagedByKey;
    this.nextSequence = stagedSequence;
    return result;
  }

  async healthCheck(): Promise<{ ok: boolean; details?: string }> {
    return { ok: true, details: `entries=${this.records.length}` };
  }

  /** Read-only snapshot of committed records for assertions or inspection. */
  snapshot(): readonly PersistedLedgerRecord[] {
    return [...this.records];
  }
}

// ---------------------------------------------------------------------------
// Bridge for Legacy `LedgerStore` (`services/ledger_write.ts`)
// ---------------------------------------------------------------------------

/**
 * Adapts a `LedgerPersistenceBoundary` to the `LedgerStore` interface used by
 * `LedgerWriteService` (`backend/src/services/ledger_write.ts`), letting the
 * nonce-guarded write route persist through the unified boundary with zero
 * breaking changes.
 */
export function createLedgerStoreAdapter(
  boundary: LedgerPersistenceBoundary,
  options: { defaultTenantId?: string } = {},
): LedgerStore {
  const defaultTenantId = options.defaultTenantId ?? 'default';
  return {
    async append(entry: LedgerEntry): Promise<void> {
      const digest =
        entry.payloadDigest ||
        createHash('sha256')
          .update(
            JSON.stringify([
              'ledger-entry/v1',
              entry.principalId,
              entry.nonce,
              entry.accountId,
              entry.direction,
              entry.amountMinor,
              entry.currency,
              entry.reference,
            ]),
          )
          .digest('hex');

      await boundary.persistEntry({
        entryId: entry.entryId,
        tenantId: defaultTenantId,
        accountId: entry.accountId,
        direction: entry.direction,
        amountMinor: entry.amountMinor,
        currency: entry.currency,
        reference: entry.reference,
        idempotencyKey: `nonce:${entry.nonce}`,
        principalId: entry.principalId,
        payloadDigest: digest,
        writtenAt: entry.writtenAt,
        metadata: { source: 'ledger_write', nonce: entry.nonce },
      });
    },
  };
}
