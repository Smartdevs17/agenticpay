/**
 * Ledger writes with a nonce-bound replay guard — Issue #1830.
 *
 * A ledger write moves money, so a captured or retried request must never be
 * applied twice. Before this guard, an authenticated caller could re-send the
 * same write (or a stolen copy of it) and the ledger would append it again.
 *
 * Protocol:
 *   1. The caller asks for a nonce (`issueNonce`). The server mints 32 random
 *      bytes, binds them to the caller's principal and gives them a short TTL.
 *      Each principal may hold only a bounded number of unused nonces, so the
 *      nonce table cannot be flooded.
 *   2. The caller sends the write with that nonce (`write`). The payload is
 *      validated first (cheap, stateless, rejects hostile input before any
 *      state changes). The nonce is then consumed atomically: it is single-use
 *      whatever happens next.
 *   3. The nonce must belong to the same principal and must not be expired.
 *      Only then is the entry appended.
 *
 * Replays are answered with `NONCE_REPLAYED`. When the replay carries the
 * exact payload that was written (an honest retry after a lost response), the
 * error includes the original entry id so the client can reconcile instead of
 * writing again. A replay with a different payload is reported as tampering.
 *
 * Consumed nonces are kept as tombstones until their original expiry. After
 * that, the nonce is unknown, and any write using it fails as `NONCE_UNKNOWN`,
 * so the tombstone window is exactly as long as the nonce could be valid.
 *
 * Every outcome emits a structured `ledger_write.*` event and bumps a counter
 * (see `snapshot()`), so replays and rejected inputs are visible.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { logger } from '../utils/logger.js';

export const LEDGER_NONCE_TTL_MS = 2 * 60_000;
export const MAX_OUTSTANDING_NONCES_PER_PRINCIPAL = 16;
/** Largest amount a single entry may carry, in minor units (i64 max). */
export const MAX_AMOUNT_MINOR = 9_223_372_036_854_775_807n;

const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PRINCIPAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:@._-]{0,127}$/;
const ACCOUNT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/;
const AMOUNT_PATTERN = /^[1-9][0-9]{0,18}$/;
const CURRENCY_PATTERN = /^[A-Z][A-Z0-9]{2,11}$/;
const MAX_REFERENCE_LENGTH = 128;
// Control characters, including Unicode line/paragraph separators and bidi overrides.
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const REQUEST_KEYS = new Set(['nonce', 'accountId', 'direction', 'amountMinor', 'currency', 'reference']);

export type LedgerDirection = 'debit' | 'credit';

export interface LedgerWriteRequest {
  nonce: string;
  accountId: string;
  direction: LedgerDirection;
  /** Positive integer amount in the currency's minor unit, as a decimal string. */
  amountMinor: string;
  currency: string;
  reference: string;
}

export interface LedgerEntry extends Omit<LedgerWriteRequest, 'nonce'> {
  entryId: string;
  principalId: string;
  nonce: string;
  writtenAt: string;
  /** SHA-256 over the canonical payload the nonce was spent on. */
  payloadDigest: string;
}

export interface IssuedNonce {
  nonce: string;
  expiresAt: string;
}

export type LedgerWriteErrorCode =
  | 'UNAUTHENTICATED'
  | 'INVALID_REQUEST'
  | 'NONCE_LIMIT'
  | 'NONCE_UNKNOWN'
  | 'NONCE_EXPIRED'
  | 'NONCE_REPLAYED'
  | 'NONCE_PRINCIPAL_MISMATCH'
  | 'LEDGER_UNAVAILABLE';

export class LedgerWriteError extends Error {
  constructor(
    readonly code: LedgerWriteErrorCode,
    message: string,
    /** For `NONCE_REPLAYED` of an identical payload: the entry already written. */
    readonly entryId?: string,
  ) {
    super(message);
    this.name = 'LedgerWriteError';
  }
}

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

export interface NonceRecord {
  nonce: string;
  principalId: string;
  issuedAt: number;
  expiresAt: number;
}

export interface ConsumedNonce extends NonceRecord {
  payloadDigest: string;
  /** Set once the entry has been appended. */
  entryId?: string;
}

export type ConsumeOutcome =
  | { kind: 'consumed'; record: NonceRecord }
  | { kind: 'replayed'; record: ConsumedNonce }
  | { kind: 'unknown' };

export interface NonceStore {
  /**
   * Atomically store `record` unless the principal already holds `limit`
   * unexpired, unused nonces.
   */
  issue(record: NonceRecord, limit: number, now: number): Promise<'issued' | 'limit'>;
  /**
   * Atomically mark the nonce as spent on `payloadDigest`. A database-backed
   * store must implement this as a single conditional update, never as a read
   * followed by a write, or two concurrent requests could both consume it.
   */
  consume(nonce: string, payloadDigest: string, now: number): Promise<ConsumeOutcome>;
  /** Record the entry a consumed nonce produced. */
  complete(nonce: string, entryId: string): Promise<void>;
}

export interface LedgerStore {
  append(entry: LedgerEntry): Promise<void>;
}

/** Process-local nonce store. Correct for one process, as used in tests and dev. */
export class InMemoryNonceStore implements NonceStore {
  private readonly open = new Map<string, NonceRecord>();
  private readonly spent = new Map<string, ConsumedNonce>();

  async issue(record: NonceRecord, limit: number, now: number): Promise<'issued' | 'limit'> {
    this.sweep(now);
    let outstanding = 0;
    for (const existing of this.open.values()) {
      if (existing.principalId === record.principalId) outstanding += 1;
    }
    if (outstanding >= limit) return 'limit';
    this.open.set(record.nonce, record);
    return 'issued';
  }

  async consume(nonce: string, payloadDigest: string, now: number): Promise<ConsumeOutcome> {
    this.sweep(now);
    // No await between the reads and the writes, so this is atomic within one process.
    const spent = this.spent.get(nonce);
    if (spent) return { kind: 'replayed', record: { ...spent } };
    const record = this.open.get(nonce);
    if (!record) return { kind: 'unknown' };
    this.open.delete(nonce);
    this.spent.set(nonce, { ...record, payloadDigest });
    return { kind: 'consumed', record };
  }

  async complete(nonce: string, entryId: string): Promise<void> {
    const spent = this.spent.get(nonce);
    if (spent) spent.entryId = entryId;
  }

  /** Expired nonces and tombstones are dropped; see the module comment for why that is safe. */
  private sweep(now: number): void {
    for (const [nonce, record] of this.open) if (record.expiresAt <= now) this.open.delete(nonce);
    for (const [nonce, record] of this.spent) if (record.expiresAt <= now) this.spent.delete(nonce);
  }
}

export class InMemoryLedgerStore implements LedgerStore {
  readonly entries: LedgerEntry[] = [];

  async append(entry: LedgerEntry): Promise<void> {
    this.entries.push(entry);
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function invalid(field: string, why: string): LedgerWriteError {
  return new LedgerWriteError('INVALID_REQUEST', `${field} ${why}`);
}

/**
 * Parse an untrusted write body. Unknown keys, non-string values, oversized or
 * malformed fields are all rejected; nothing is coerced.
 */
export function parseLedgerWriteRequest(body: unknown): LedgerWriteRequest {
  if (!isPlainObject(body)) throw invalid('body', 'must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!REQUEST_KEYS.has(key)) throw invalid(key, 'is not an accepted field');
  }
  const { nonce, accountId, direction, amountMinor, currency, reference } = body;

  if (typeof nonce !== 'string' || !NONCE_PATTERN.test(nonce)) {
    throw invalid('nonce', 'must be a nonce issued by this service');
  }
  if (typeof accountId !== 'string' || !ACCOUNT_PATTERN.test(accountId)) {
    throw invalid('accountId', 'must be 1-64 characters of [A-Za-z0-9:_-]');
  }
  if (direction !== 'debit' && direction !== 'credit') {
    throw invalid('direction', 'must be "debit" or "credit"');
  }
  if (typeof amountMinor !== 'string' || !AMOUNT_PATTERN.test(amountMinor)) {
    throw invalid('amountMinor', 'must be a positive integer string in minor units');
  }
  if (BigInt(amountMinor) > MAX_AMOUNT_MINOR) throw invalid('amountMinor', 'is too large');
  if (typeof currency !== 'string' || !CURRENCY_PATTERN.test(currency)) {
    throw invalid('currency', 'must be an upper-case currency or asset code');
  }
  if (
    typeof reference !== 'string' ||
    reference.trim().length === 0 ||
    reference.length > MAX_REFERENCE_LENGTH ||
    UNSAFE_TEXT.test(reference)
  ) {
    throw invalid('reference', `must be 1-${MAX_REFERENCE_LENGTH} printable characters`);
  }
  return { nonce, accountId, direction, amountMinor, currency, reference };
}

/** Digest of everything the nonce authorises, bound to the principal. */
export function ledgerPayloadDigest(principalId: string, request: LedgerWriteRequest): string {
  const canonical = JSON.stringify([
    'ledger-write/v1',
    principalId,
    request.nonce,
    request.accountId,
    request.direction,
    request.amountMinor,
    request.currency,
    request.reference,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

export type LedgerWriteEventName =
  | 'ledger_write.nonce_issued'
  | 'ledger_write.nonce_limited'
  | 'ledger_write.written'
  | 'ledger_write.rejected'
  | 'ledger_write.replay_blocked'
  | 'ledger_write.failed';

export interface LedgerWriteEvent {
  name: LedgerWriteEventName;
  principalId?: string;
  reason?: string;
  entryId?: string;
}

export type LedgerWriteEventSink = (event: LedgerWriteEvent) => void;

const defaultSink: LedgerWriteEventSink = ({ name, ...fields }) => {
  const log = name === 'ledger_write.written' || name === 'ledger_write.nonce_issued' ? logger.info : logger.warn;
  log(JSON.stringify({ service: 'ledger-write', event: name, ...fields }));
};

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface LedgerWriteServiceDeps {
  nonces: NonceStore;
  ledger: LedgerStore;
  now?: () => number;
  nonceTtlMs?: number;
  maxOutstandingNonces?: number;
  onEvent?: LedgerWriteEventSink;
}

export class LedgerWriteService {
  private readonly now: () => number;
  private readonly nonceTtlMs: number;
  private readonly maxOutstanding: number;
  private readonly sink: LedgerWriteEventSink;
  private readonly counters = new Map<string, number>();

  constructor(private readonly deps: LedgerWriteServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.nonceTtlMs = deps.nonceTtlMs ?? LEDGER_NONCE_TTL_MS;
    this.maxOutstanding = deps.maxOutstandingNonces ?? MAX_OUTSTANDING_NONCES_PER_PRINCIPAL;
    this.sink = deps.onEvent ?? defaultSink;
  }

  /** Mint a single-use nonce bound to `principalId`. */
  async issueNonce(principalId: string | null | undefined): Promise<IssuedNonce> {
    const principal = this.requirePrincipal(principalId);
    const now = this.now();
    const record: NonceRecord = {
      nonce: randomBytes(32).toString('base64url'),
      principalId: principal,
      issuedAt: now,
      expiresAt: now + this.nonceTtlMs,
    };
    if ((await this.deps.nonces.issue(record, this.maxOutstanding, now)) === 'limit') {
      this.emit({ name: 'ledger_write.nonce_limited', principalId: principal });
      throw new LedgerWriteError('NONCE_LIMIT', 'Too many unused ledger nonces; use or let them expire');
    }
    this.emit({ name: 'ledger_write.nonce_issued', principalId: principal });
    return { nonce: record.nonce, expiresAt: new Date(record.expiresAt).toISOString() };
  }

  /** Validate, spend the nonce, and append exactly one ledger entry. */
  async write(principalId: string | null | undefined, body: unknown): Promise<LedgerEntry> {
    const principal = this.requirePrincipal(principalId);
    let request: LedgerWriteRequest;
    try {
      request = parseLedgerWriteRequest(body);
    } catch (error) {
      this.emit({ name: 'ledger_write.rejected', principalId: principal, reason: 'INVALID_REQUEST' });
      throw error;
    }

    const now = this.now();
    const payloadDigest = ledgerPayloadDigest(principal, request);
    const outcome = await this.deps.nonces.consume(request.nonce, payloadDigest, now);

    if (outcome.kind === 'unknown') {
      this.emit({ name: 'ledger_write.rejected', principalId: principal, reason: 'NONCE_UNKNOWN' });
      throw new LedgerWriteError('NONCE_UNKNOWN', 'Nonce was not issued by this service or has expired');
    }
    if (outcome.kind === 'replayed') {
      const samePayload = outcome.record.payloadDigest === payloadDigest;
      this.emit({
        name: 'ledger_write.replay_blocked',
        principalId: principal,
        reason: samePayload ? 'duplicate' : 'payload_mismatch',
        ...(samePayload && outcome.record.entryId ? { entryId: outcome.record.entryId } : {}),
      });
      throw new LedgerWriteError(
        'NONCE_REPLAYED',
        samePayload ? 'This write was already submitted' : 'Nonce was already spent on a different write',
        samePayload ? outcome.record.entryId : undefined,
      );
    }
    if (outcome.record.principalId !== principal) {
      this.emit({ name: 'ledger_write.rejected', principalId: principal, reason: 'NONCE_PRINCIPAL_MISMATCH' });
      throw new LedgerWriteError('NONCE_PRINCIPAL_MISMATCH', 'Nonce was issued to a different principal');
    }
    if (outcome.record.expiresAt <= now) {
      this.emit({ name: 'ledger_write.rejected', principalId: principal, reason: 'NONCE_EXPIRED' });
      throw new LedgerWriteError('NONCE_EXPIRED', 'Nonce has expired; request a new one');
    }

    const entry: LedgerEntry = {
      entryId: randomUUID(),
      principalId: principal,
      nonce: request.nonce,
      accountId: request.accountId,
      direction: request.direction,
      amountMinor: request.amountMinor,
      currency: request.currency,
      reference: request.reference,
      writtenAt: new Date(now).toISOString(),
      payloadDigest,
    };
    try {
      await this.deps.ledger.append(entry);
    } catch {
      // The nonce stays spent: the client must fetch a new one, so a write can
      // never be applied twice even if this append partially succeeded.
      this.emit({ name: 'ledger_write.failed', principalId: principal, reason: 'LEDGER_UNAVAILABLE' });
      throw new LedgerWriteError('LEDGER_UNAVAILABLE', 'The ledger could not record the entry');
    }
    await this.deps.nonces.complete(request.nonce, entry.entryId);
    this.emit({ name: 'ledger_write.written', principalId: principal, entryId: entry.entryId });
    return entry;
  }

  /** Counters keyed by event name (and reason), for a metrics scrape or a test. */
  snapshot(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.counters);
  }

  private requirePrincipal(principalId: string | null | undefined): string {
    if (typeof principalId !== 'string' || !PRINCIPAL_PATTERN.test(principalId)) {
      this.emit({ name: 'ledger_write.rejected', reason: 'UNAUTHENTICATED' });
      throw new LedgerWriteError('UNAUTHENTICATED', 'A ledger write requires an authenticated principal');
    }
    return principalId;
  }

  private emit(event: LedgerWriteEvent): void {
    const key = event.reason ? `${event.name}.${event.reason}` : event.name;
    this.counters.set(key, (this.counters.get(key) ?? 0) + 1);
    try {
      this.sink(event);
    } catch {
      // Observability must never break a write.
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP mapping
// ---------------------------------------------------------------------------

export const LEDGER_WRITE_HTTP_STATUS: Record<LedgerWriteErrorCode, number> = {
  UNAUTHENTICATED: 401,
  INVALID_REQUEST: 400,
  NONCE_LIMIT: 429,
  NONCE_UNKNOWN: 409,
  NONCE_EXPIRED: 409,
  NONCE_REPLAYED: 409,
  NONCE_PRINCIPAL_MISMATCH: 403,
  LEDGER_UNAVAILABLE: 503,
};

export interface LedgerHttpResult {
  status: number;
  body: unknown;
}

/** Map a service call onto an HTTP status and JSON body; framework-free. */
export async function toLedgerHttpResult<T>(
  run: () => Promise<T>,
  successStatus: number,
): Promise<LedgerHttpResult> {
  try {
    return { status: successStatus, body: { data: await run() } };
  } catch (error) {
    if (error instanceof LedgerWriteError) {
      return {
        status: LEDGER_WRITE_HTTP_STATUS[error.code],
        body: {
          error: {
            code: error.code,
            message: error.message,
            ...(error.entryId ? { entryId: error.entryId } : {}),
          },
        },
      };
    }
    return { status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'Ledger write failed' } } };
  }
}
