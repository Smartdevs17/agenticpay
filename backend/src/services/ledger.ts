/**
 * Ledger Domain Service — Issue #1630.
 *
 * Owns ledger domain validation, canonical payload hashing, single-entry and
 * double-entry transfer orchestration, and BigInt balance computation while
 * delegating all storage concerns to `LedgerPersistenceBoundary`
 * (`backend/src/lib/persistence.ts`).
 */
import { createHash } from 'node:crypto';
import { logger } from '../utils/logger.js';
import {
  InMemoryLedgerPersistenceAdapter,
  LedgerPersistenceBoundary,
  PersistenceError,
  type LedgerPersistenceAdapter,
  type LedgerQueryFilter,
  type PersistedLedgerRecord,
  type PersistenceCallContext,
  type PersistenceHealthStatus,
  type PersistenceTelemetrySink,
} from '../lib/persistence.js';
import { MAX_AMOUNT_MINOR, type LedgerDirection } from './ledger_write.js';

const TENANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/;
const ACCOUNT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/;
const PRINCIPAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:@._-]{0,127}$/;
const AMOUNT_PATTERN = /^[1-9][0-9]{0,18}$/;
const CURRENCY_PATTERN = /^[A-Z][A-Z0-9]{2,11}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._/-]{0,127}$/;
const MAX_REFERENCE_LENGTH = 128;
// Control characters, line/paragraph separators, and Unicode bidi overrides.
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

export type LedgerDomainErrorCode =
  | 'VALIDATION_ERROR'
  | 'SELF_TRANSFER'
  | 'IDEMPOTENCY_CONFLICT'
  | 'PERSISTENCE_ERROR';

export class LedgerDomainError extends Error {
  readonly code: LedgerDomainErrorCode;
  readonly existingRecordId?: string;
  readonly cause?: unknown;

  constructor(
    code: LedgerDomainErrorCode,
    message: string,
    options: { existingRecordId?: string; cause?: unknown } = {},
  ) {
    super(message);
    this.name = 'LedgerDomainError';
    this.code = code;
    this.existingRecordId = options.existingRecordId;
    this.cause = options.cause;
  }
}

export interface RecordEntryInput {
  readonly tenantId: string;
  readonly accountId: string;
  readonly direction: LedgerDirection;
  readonly amountMinor: string;
  readonly currency: string;
  readonly reference: string;
  readonly idempotencyKey: string;
  readonly principalId: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface RecordEntryResult {
  readonly entry: PersistedLedgerRecord;
  readonly idempotent: boolean;
}

export interface RecordTransferInput {
  readonly tenantId: string;
  readonly fromAccountId: string;
  readonly toAccountId: string;
  readonly amountMinor: string;
  readonly currency: string;
  readonly reference: string;
  readonly idempotencyKey: string;
  readonly principalId: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface RecordTransferResult {
  readonly debitEntry: PersistedLedgerRecord;
  readonly creditEntry: PersistedLedgerRecord;
  readonly idempotent: boolean;
}

export interface AccountBalance {
  readonly tenantId: string;
  readonly accountId: string;
  readonly currency: string;
  /** Net balance (`credits - debits`) in minor units as a signed decimal string. */
  readonly balanceMinor: string;
  readonly entryCount: number;
}

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

export type LedgerServiceEventName =
  | 'ledger.entry_recorded'
  | 'ledger.entry_replayed'
  | 'ledger.transfer_recorded'
  | 'ledger.transfer_replayed'
  | 'ledger.validation_failed'
  | 'ledger.persistence_failed';

export interface LedgerServiceEvent {
  readonly name: LedgerServiceEventName;
  readonly tenantId?: string;
  readonly correlationId?: string;
  readonly entryId?: string;
  readonly reason?: string;
}

export type LedgerServiceEventSink = (event: LedgerServiceEvent) => void;

const defaultServiceSink: LedgerServiceEventSink = (event) => {
  const isWarning =
    event.name === 'ledger.validation_failed' || event.name === 'ledger.persistence_failed';
  const log = isWarning ? logger.warn : logger.info;
  log(JSON.stringify({ service: 'ledger', ...event }));
};

// ---------------------------------------------------------------------------
// Validation & Hashing
// ---------------------------------------------------------------------------

function assertMatch(value: unknown, pattern: RegExp, field: string, rule: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new LedgerDomainError('VALIDATION_ERROR', `${field} ${rule}`);
  }
  return value;
}

function validateAmount(amountMinor: unknown): string {
  const raw = assertMatch(
    amountMinor,
    AMOUNT_PATTERN,
    'amountMinor',
    'must be a positive integer string in minor units',
  );
  if (BigInt(raw) > MAX_AMOUNT_MINOR) {
    throw new LedgerDomainError('VALIDATION_ERROR', 'amountMinor exceeds i64 maximum');
  }
  return raw;
}

function validateReference(reference: unknown): string {
  if (
    typeof reference !== 'string' ||
    reference.trim().length === 0 ||
    reference.length > MAX_REFERENCE_LENGTH ||
    UNSAFE_TEXT.test(reference)
  ) {
    throw new LedgerDomainError(
      'VALIDATION_ERROR',
      `reference must be 1-${MAX_REFERENCE_LENGTH} printable characters`,
    );
  }
  return reference;
}

function validateMetadata(
  metadata: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (metadata === undefined) return undefined;
  const cleaned: Record<string, string> = {};
  const keys = Object.keys(metadata);
  if (keys.length > 16) {
    throw new LedgerDomainError('VALIDATION_ERROR', 'metadata cannot contain more than 16 keys');
  }
  for (const key of keys) {
    const val = metadata[key];
    if (
      key.length === 0 ||
      key.length > 64 ||
      UNSAFE_TEXT.test(key) ||
      typeof val !== 'string' ||
      val.length > 256 ||
      UNSAFE_TEXT.test(val)
    ) {
      throw new LedgerDomainError('VALIDATION_ERROR', `metadata["${key}"] is invalid`);
    }
    cleaned[key] = val;
  }
  return cleaned;
}

export function computeLedgerEntryDigest(input: {
  tenantId: string;
  accountId: string;
  direction: LedgerDirection;
  amountMinor: string;
  currency: string;
  reference: string;
  idempotencyKey: string;
  principalId: string;
}): string {
  const canonical = JSON.stringify([
    'ledger-domain/v1',
    input.tenantId,
    input.accountId,
    input.direction,
    input.amountMinor,
    input.currency,
    input.reference,
    input.idempotencyKey,
    input.principalId,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface LedgerServiceDeps {
  readonly boundary: LedgerPersistenceBoundary;
  readonly onEvent?: LedgerServiceEventSink;
}

export class LedgerService {
  private readonly boundary: LedgerPersistenceBoundary;
  private readonly sink: LedgerServiceEventSink;
  private readonly counters = new Map<string, number>();

  constructor(deps: LedgerServiceDeps) {
    this.boundary = deps.boundary;
    this.sink = deps.onEvent ?? defaultServiceSink;
  }

  /** Validate and persist a single ledger entry through the persistence boundary. */
  async recordEntry(
    input: RecordEntryInput,
    context: PersistenceCallContext = {},
  ): Promise<RecordEntryResult> {
    let validated: RecordEntryInput;
    try {
      validated = this.validateEntryInput(input);
    } catch (error) {
      this.emit({
        name: 'ledger.validation_failed',
        tenantId: typeof input?.tenantId === 'string' ? input.tenantId : undefined,
        correlationId: context.correlationId,
        reason: error instanceof Error ? error.message : 'invalid input',
      });
      throw error;
    }

    const payloadDigest = computeLedgerEntryDigest(validated);
    try {
      const result = await this.boundary.persistEntry(
        {
          tenantId: validated.tenantId,
          accountId: validated.accountId,
          direction: validated.direction,
          amountMinor: validated.amountMinor,
          currency: validated.currency,
          reference: validated.reference,
          idempotencyKey: validated.idempotencyKey,
          principalId: validated.principalId,
          payloadDigest,
          metadata: validated.metadata,
        },
        context,
      );

      this.emit({
        name: result.idempotent ? 'ledger.entry_replayed' : 'ledger.entry_recorded',
        tenantId: validated.tenantId,
        correlationId: context.correlationId,
        entryId: result.record.entryId,
      });

      return { entry: result.record, idempotent: result.idempotent };
    } catch (error) {
      throw this.mapPersistenceError(error, validated.tenantId, context.correlationId);
    }
  }

  /**
   * Atomically record a double-entry transfer (one debit + one credit leg)
   * inside a single persistence boundary transaction.
   */
  async recordTransfer(
    input: RecordTransferInput,
    context: PersistenceCallContext = {},
  ): Promise<RecordTransferResult> {
    let validated: RecordTransferInput;
    try {
      validated = this.validateTransferInput(input);
    } catch (error) {
      this.emit({
        name: 'ledger.validation_failed',
        tenantId: typeof input?.tenantId === 'string' ? input.tenantId : undefined,
        correlationId: context.correlationId,
        reason: error instanceof Error ? error.message : 'invalid transfer',
      });
      throw error;
    }

    const debitKey = `${validated.idempotencyKey}:debit`;
    const creditKey = `${validated.idempotencyKey}:credit`;

    const debitDraft = {
      tenantId: validated.tenantId,
      accountId: validated.fromAccountId,
      direction: 'debit' as const,
      amountMinor: validated.amountMinor,
      currency: validated.currency,
      reference: validated.reference,
      idempotencyKey: debitKey,
      principalId: validated.principalId,
      payloadDigest: computeLedgerEntryDigest({
        tenantId: validated.tenantId,
        accountId: validated.fromAccountId,
        direction: 'debit',
        amountMinor: validated.amountMinor,
        currency: validated.currency,
        reference: validated.reference,
        idempotencyKey: debitKey,
        principalId: validated.principalId,
      }),
      metadata: {
        ...(validated.metadata ?? {}),
        transferKey: validated.idempotencyKey,
        counterpartyAccountId: validated.toAccountId,
      },
    };

    const creditDraft = {
      tenantId: validated.tenantId,
      accountId: validated.toAccountId,
      direction: 'credit' as const,
      amountMinor: validated.amountMinor,
      currency: validated.currency,
      reference: validated.reference,
      idempotencyKey: creditKey,
      principalId: validated.principalId,
      payloadDigest: computeLedgerEntryDigest({
        tenantId: validated.tenantId,
        accountId: validated.toAccountId,
        direction: 'credit',
        amountMinor: validated.amountMinor,
        currency: validated.currency,
        reference: validated.reference,
        idempotencyKey: creditKey,
        principalId: validated.principalId,
      }),
      metadata: {
        ...(validated.metadata ?? {}),
        transferKey: validated.idempotencyKey,
        counterpartyAccountId: validated.fromAccountId,
      },
    };

    try {
      const result = await this.boundary.persistBatch([debitDraft, creditDraft], context);
      const [debitEntry, creditEntry] = result.records;
      this.emit({
        name: result.idempotent ? 'ledger.transfer_replayed' : 'ledger.transfer_recorded',
        tenantId: validated.tenantId,
        correlationId: context.correlationId,
        entryId: debitEntry.entryId,
      });
      return { debitEntry, creditEntry, idempotent: result.idempotent };
    } catch (error) {
      throw this.mapPersistenceError(error, validated.tenantId, context.correlationId);
    }
  }

  /** Compute an account's net balance (`credits - debits`) using exact BigInt arithmetic. */
  async getAccountBalance(
    tenantId: string,
    accountId: string,
    currency: string,
    context: PersistenceCallContext = {},
  ): Promise<AccountBalance> {
    const validTenant = assertMatch(tenantId, TENANT_PATTERN, 'tenantId', 'must be 1-64 valid characters');
    const validAccount = assertMatch(accountId, ACCOUNT_PATTERN, 'accountId', 'must be 1-64 valid characters');
    const validCurrency = assertMatch(
      currency,
      CURRENCY_PATTERN,
      'currency',
      'must be an upper-case currency or asset code',
    );

    let balance = 0n;
    let entryCount = 0;
    let afterSequence = 0;
    const pageSize = 500;

    while (true) {
      const page = await this.boundary.queryEntries(
        {
          tenantId: validTenant,
          accountId: validAccount,
          currency: validCurrency,
          afterSequence,
          limit: pageSize,
        },
        context,
      );
      for (const entry of page) {
        const amount = BigInt(entry.amountMinor);
        balance += entry.direction === 'credit' ? amount : -amount;
        entryCount += 1;
        afterSequence = entry.sequence;
      }
      if (page.length < pageSize) break;
    }

    return {
      tenantId: validTenant,
      accountId: validAccount,
      currency: validCurrency,
      balanceMinor: balance.toString(),
      entryCount,
    };
  }

  async listEntries(
    filter: LedgerQueryFilter,
    context: PersistenceCallContext = {},
  ): Promise<readonly PersistedLedgerRecord[]> {
    assertMatch(filter.tenantId, TENANT_PATTERN, 'tenantId', 'must be 1-64 valid characters');
    return this.boundary.queryEntries(filter, context);
  }

  async healthCheck(): Promise<PersistenceHealthStatus> {
    return this.boundary.healthCheck();
  }

  /** Combined counters from both the domain service and the persistence boundary. */
  metrics(): Readonly<Record<string, number>> {
    return {
      ...this.boundary.metrics(),
      ...Object.fromEntries(this.counters),
    };
  }

  private validateEntryInput(input: RecordEntryInput): RecordEntryInput {
    const tenantId = assertMatch(input.tenantId, TENANT_PATTERN, 'tenantId', 'must be 1-64 valid characters');
    const accountId = assertMatch(
      input.accountId,
      ACCOUNT_PATTERN,
      'accountId',
      'must be 1-64 characters of [A-Za-z0-9:_-]',
    );
    if (input.direction !== 'debit' && input.direction !== 'credit') {
      throw new LedgerDomainError('VALIDATION_ERROR', 'direction must be "debit" or "credit"');
    }
    const amountMinor = validateAmount(input.amountMinor);
    const currency = assertMatch(
      input.currency,
      CURRENCY_PATTERN,
      'currency',
      'must be an upper-case currency or asset code',
    );
    const reference = validateReference(input.reference);
    const idempotencyKey = assertMatch(
      input.idempotencyKey,
      IDEMPOTENCY_KEY_PATTERN,
      'idempotencyKey',
      'must be 1-128 valid characters',
    );
    const principalId = assertMatch(
      input.principalId,
      PRINCIPAL_PATTERN,
      'principalId',
      'must be 1-128 valid characters',
    );
    const metadata = validateMetadata(input.metadata);

    return {
      tenantId,
      accountId,
      direction: input.direction,
      amountMinor,
      currency,
      reference,
      idempotencyKey,
      principalId,
      metadata,
    };
  }

  private validateTransferInput(input: RecordTransferInput): RecordTransferInput {
    const tenantId = assertMatch(input.tenantId, TENANT_PATTERN, 'tenantId', 'must be 1-64 valid characters');
    const fromAccountId = assertMatch(
      input.fromAccountId,
      ACCOUNT_PATTERN,
      'fromAccountId',
      'must be 1-64 characters of [A-Za-z0-9:_-]',
    );
    const toAccountId = assertMatch(
      input.toAccountId,
      ACCOUNT_PATTERN,
      'toAccountId',
      'must be 1-64 characters of [A-Za-z0-9:_-]',
    );
    if (fromAccountId === toAccountId) {
      throw new LedgerDomainError('SELF_TRANSFER', 'fromAccountId and toAccountId must be distinct');
    }
    const amountMinor = validateAmount(input.amountMinor);
    const currency = assertMatch(
      input.currency,
      CURRENCY_PATTERN,
      'currency',
      'must be an upper-case currency or asset code',
    );
    const reference = validateReference(input.reference);
    const idempotencyKey = assertMatch(
      input.idempotencyKey,
      IDEMPOTENCY_KEY_PATTERN,
      'idempotencyKey',
      'must be 1-128 valid characters',
    );
    const principalId = assertMatch(
      input.principalId,
      PRINCIPAL_PATTERN,
      'principalId',
      'must be 1-128 valid characters',
    );
    const metadata = validateMetadata(input.metadata);

    return {
      tenantId,
      fromAccountId,
      toAccountId,
      amountMinor,
      currency,
      reference,
      idempotencyKey,
      principalId,
      metadata,
    };
  }

  private mapPersistenceError(
    error: unknown,
    tenantId: string,
    correlationId?: string,
  ): LedgerDomainError {
    if (error instanceof PersistenceError && error.code === 'DUPLICATE_IDEMPOTENCY_KEY') {
      this.emit({
        name: 'ledger.persistence_failed',
        tenantId,
        correlationId,
        reason: error.code,
      });
      return new LedgerDomainError('IDEMPOTENCY_CONFLICT', error.message, {
        existingRecordId: error.existingRecordId,
        cause: error,
      });
    }
    const reason = error instanceof PersistenceError ? error.code : 'UNKNOWN';
    this.emit({
      name: 'ledger.persistence_failed',
      tenantId,
      correlationId,
      reason,
    });
    return new LedgerDomainError(
      'PERSISTENCE_ERROR',
      error instanceof Error ? error.message : 'Ledger persistence failed',
      { cause: error },
    );
  }

  private emit(event: LedgerServiceEvent): void {
    const key = event.reason ? `${event.name}.${event.reason}` : event.name;
    this.counters.set(key, (this.counters.get(key) ?? 0) + 1);
    try {
      this.sink(event);
    } catch {
      // Observability hooks must never interfere with ledger operations.
    }
  }
}

export interface CreateLedgerServiceOptions {
  readonly adapter?: LedgerPersistenceAdapter;
  readonly maxRetries?: number;
  readonly baseBackoffMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onPersistenceEvent?: PersistenceTelemetrySink;
  readonly onServiceEvent?: LedgerServiceEventSink;
}

/** Convenience factory wiring a `LedgerService` over a `LedgerPersistenceBoundary`. */
export function createLedgerService(options: CreateLedgerServiceOptions = {}): {
  service: LedgerService;
  boundary: LedgerPersistenceBoundary;
  adapter: LedgerPersistenceAdapter;
} {
  const adapter = options.adapter ?? new InMemoryLedgerPersistenceAdapter();
  const boundary = new LedgerPersistenceBoundary({
    adapter,
    maxRetries: options.maxRetries,
    baseBackoffMs: options.baseBackoffMs,
    now: options.now,
    sleep: options.sleep,
    onEvent: options.onPersistenceEvent,
  });
  const service = new LedgerService({
    boundary,
    onEvent: options.onServiceEvent,
  });
  return { service, boundary, adapter };
}
