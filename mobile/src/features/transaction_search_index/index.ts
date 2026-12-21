/**
 * On-device transaction search index with a signed audit trail (#1748).
 *
 * The mobile app keeps the signed-in account's transactions in an inverted
 * token index so search works offline and does not send what the user types
 * to the server. The index belongs to one account: records for any other
 * account are refused, and only that account may search it.
 *
 * - Tokens come from the transaction id, counterparty address and name, asset
 *   code and memo, lower-cased and split on non-alphanumerics. Every query
 *   token must prefix-match a token of the record (AND semantics).
 * - Filters: status, direction, asset, amount range (integer minor units) and
 *   a created-at range. Results are newest first with the id as tie-break.
 * - Pagination uses an opaque cursor bound to the query digest, so a cursor
 *   cannot be replayed against a different query.
 * - `upsert` is idempotent: re-indexing identical content changes nothing and
 *   writes no audit entry.
 * - Every change and every search appends a signed, hash-chained audit entry
 *   (`./audit.ts`). Searches are logged by query digest, never by text. A
 *   change is applied only after its entry is signed.
 */
import {
  TransactionAuditTrail,
  sha256Hex,
  type TransactionAuditEntry,
  type TransactionAuditSigner,
  type TransactionAuditVerification,
} from './audit';

export * from './audit';

export type TransactionDirection = 'incoming' | 'outgoing';
export type TransactionStatus = 'pending' | 'completed' | 'failed';

export interface IndexedTransaction {
  id: string;
  accountId: string;
  direction: TransactionDirection;
  /** Stellar account (G...) or other counterparty address. */
  counterparty: string;
  counterpartyName?: string;
  asset: string;
  /** Integer minor units as a decimal string. */
  amountMinor: string;
  /** Decimal places of `asset`; 7 for Stellar assets. */
  decimals: number;
  memo?: string;
  status: TransactionStatus;
  /** ISO timestamp. */
  createdAt: string;
}

export interface TransactionSearchQuery {
  text?: string;
  status?: TransactionStatus;
  direction?: TransactionDirection;
  asset?: string;
  minAmountMinor?: string;
  maxAmountMinor?: string;
  /** Inclusive ISO lower bound on `createdAt`. */
  from?: string;
  /** Exclusive ISO upper bound on `createdAt`. */
  to?: string;
  limit?: number;
  cursor?: string;
}

export interface TransactionSearchPage {
  results: IndexedTransaction[];
  total: number;
  nextCursor: string | null;
  queryDigest: string;
  auditSeq: number;
}

export type TransactionSearchErrorCode =
  | 'INVALID_TRANSACTION'
  | 'INVALID_QUERY'
  | 'INVALID_CURSOR'
  | 'ACCOUNT_MISMATCH'
  | 'NOT_AUTHORIZED'
  | 'INDEX_FULL'
  | 'NOT_FOUND'
  | 'AUDIT_FAILED';

export class TransactionSearchError extends Error {
  readonly code: TransactionSearchErrorCode;

  constructor(code: TransactionSearchErrorCode, message: string) {
    super(message);
    this.name = 'TransactionSearchError';
    this.code = code;
  }
}

function fail(code: TransactionSearchErrorCode, message: string): never {
  throw new TransactionSearchError(code, message);
}

export type TransactionSearchEventName =
  | 'transaction_search.indexed'
  | 'transaction_search.unchanged'
  | 'transaction_search.removed'
  | 'transaction_search.rebuilt'
  | 'transaction_search.searched'
  | 'transaction_search.rejected';

export interface TransactionSearchEvents {
  emit(event: { name: TransactionSearchEventName; [key: string]: unknown }): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createTransactionSearchEvents(
  write: (line: string) => void = (line) => console.info(line),
): TransactionSearchEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const key = event.reason ? `${event.name}.${String(event.reason)}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'transaction-search-index', event: name, ...fields }));
      } catch {
        // Observability must never break search.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ASSET = /^[A-Za-z0-9]{1,12}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,37})$/;
const STATUSES: readonly TransactionStatus[] = ['pending', 'completed', 'failed'];
const DIRECTIONS: readonly TransactionDirection[] = ['incoming', 'outgoing'];
export const MAX_QUERY_LENGTH = 200;
export const MAX_QUERY_TOKENS = 8;
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_MAX_INDEXED = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) fail('INVALID_TRANSACTION', `${field} must be a string of at most ${max} characters`);
  return value;
}

export function validateIndexedTransaction(input: unknown): IndexedTransaction {
  if (!isRecord(input)) fail('INVALID_TRANSACTION', 'transaction must be an object');
  const { id, accountId, direction, counterparty, asset, amountMinor, decimals, status, createdAt } = input;
  if (typeof id !== 'string' || !ID.test(id)) fail('INVALID_TRANSACTION', 'id is invalid');
  if (typeof accountId !== 'string' || !ID.test(accountId)) fail('INVALID_TRANSACTION', 'accountId is invalid');
  if (!DIRECTIONS.includes(direction as TransactionDirection)) fail('INVALID_TRANSACTION', 'direction is invalid');
  if (typeof counterparty !== 'string' || counterparty.length === 0 || counterparty.length > 128) {
    fail('INVALID_TRANSACTION', 'counterparty is invalid');
  }
  if (typeof asset !== 'string' || !ASSET.test(asset)) fail('INVALID_TRANSACTION', 'asset is invalid');
  if (typeof amountMinor !== 'string' || !AMOUNT.test(amountMinor)) fail('INVALID_TRANSACTION', 'amountMinor must be an integer string');
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    fail('INVALID_TRANSACTION', 'decimals must be an integer between 0 and 18');
  }
  if (!STATUSES.includes(status as TransactionStatus)) fail('INVALID_TRANSACTION', 'status is invalid');
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) fail('INVALID_TRANSACTION', 'createdAt is invalid');
  const counterpartyName = optionalText(input.counterpartyName, 'counterpartyName', 120);
  const memo = optionalText(input.memo, 'memo', 280);
  return {
    id,
    accountId,
    direction: direction as TransactionDirection,
    counterparty,
    ...(counterpartyName !== undefined ? { counterpartyName } : {}),
    asset: asset.toUpperCase(),
    amountMinor,
    decimals,
    ...(memo !== undefined ? { memo } : {}),
    status: status as TransactionStatus,
    createdAt: new Date(createdAt).toISOString(),
  };
}

/** Lower-cased alphanumeric tokens; accents are folded so "José" matches "jose". */
export function tokenize(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function recordTokens(record: IndexedTransaction): Set<string> {
  return new Set(
    [record.id, record.counterparty, record.counterpartyName ?? '', record.asset, record.memo ?? ''].flatMap((part) => tokenize(part)),
  );
}

function sameRecord(a: IndexedTransaction, b: IndexedTransaction): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

interface NormalizedQuery {
  tokens: string[];
  status?: TransactionStatus;
  direction?: TransactionDirection;
  asset?: string;
  minAmountMinor?: bigint;
  maxAmountMinor?: bigint;
  from?: number;
  to?: number;
  limit: number;
}

function normalizeQuery(input: unknown): NormalizedQuery {
  if (!isRecord(input)) fail('INVALID_QUERY', 'query must be an object');
  const text = input.text ?? '';
  if (typeof text !== 'string' || text.length > MAX_QUERY_LENGTH) fail('INVALID_QUERY', `text must be at most ${MAX_QUERY_LENGTH} characters`);
  const tokens = [...new Set(tokenize(text))].sort();
  if (tokens.length > MAX_QUERY_TOKENS) fail('INVALID_QUERY', `at most ${MAX_QUERY_TOKENS} search terms are allowed`);
  const query: NormalizedQuery = { tokens, limit: DEFAULT_PAGE_SIZE };
  if (input.status !== undefined) {
    if (!STATUSES.includes(input.status as TransactionStatus)) fail('INVALID_QUERY', 'status is invalid');
    query.status = input.status as TransactionStatus;
  }
  if (input.direction !== undefined) {
    if (!DIRECTIONS.includes(input.direction as TransactionDirection)) fail('INVALID_QUERY', 'direction is invalid');
    query.direction = input.direction as TransactionDirection;
  }
  if (input.asset !== undefined) {
    if (typeof input.asset !== 'string' || !ASSET.test(input.asset)) fail('INVALID_QUERY', 'asset is invalid');
    query.asset = input.asset.toUpperCase();
  }
  for (const key of ['minAmountMinor', 'maxAmountMinor'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !AMOUNT.test(value)) fail('INVALID_QUERY', `${key} must be an integer string`);
    query[key] = BigInt(value);
  }
  if (query.minAmountMinor !== undefined && query.maxAmountMinor !== undefined && query.minAmountMinor > query.maxAmountMinor) {
    fail('INVALID_QUERY', 'minAmountMinor is greater than maxAmountMinor');
  }
  for (const key of ['from', 'to'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
    if (!Number.isFinite(parsed)) fail('INVALID_QUERY', `${key} must be an ISO timestamp`);
    query[key] = parsed;
  }
  if (input.limit !== undefined) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > MAX_PAGE_SIZE) {
      fail('INVALID_QUERY', `limit must be an integer between 1 and ${MAX_PAGE_SIZE}`);
    }
    query.limit = input.limit;
  }
  return query;
}

function canonicalQuery(query: NormalizedQuery): string {
  return JSON.stringify([
    query.tokens,
    query.status ?? null,
    query.direction ?? null,
    query.asset ?? null,
    query.minAmountMinor?.toString() ?? null,
    query.maxAmountMinor?.toString() ?? null,
    query.from ?? null,
    query.to ?? null,
  ]);
}

function encodeCursor(queryDigest: string, offset: number): string {
  return btoa(`${queryDigest.slice(0, 16)}:${offset}`).replace(/=+$/, '');
}

function decodeCursor(cursor: unknown, queryDigest: string): number {
  if (typeof cursor !== 'string' || cursor.length > 64) fail('INVALID_CURSOR', 'cursor is invalid');
  let decoded: string;
  try {
    decoded = atob(cursor);
  } catch {
    fail('INVALID_CURSOR', 'cursor is invalid');
  }
  const match = /^([0-9a-f]{16}):(\d{1,7})$/.exec(decoded);
  if (!match || match[1] !== queryDigest.slice(0, 16)) fail('INVALID_CURSOR', 'cursor belongs to a different query');
  return Number(match[2]);
}

export interface TransactionSearchIndexOptions {
  /** The signed-in account this index belongs to. */
  accountId: string;
  signer: TransactionAuditSigner;
  now?: () => Date;
  events?: TransactionSearchEvents;
  maxIndexed?: number;
  maxAuditEntries?: number;
}

export interface SearchContext {
  /** Account of the session asking; must own the index. */
  viewerAccountId: string;
}

export class TransactionSearchIndex {
  readonly accountId: string;
  private readonly records = new Map<string, IndexedTransaction>();
  private readonly postings = new Map<string, Set<string>>();
  private readonly tokensById = new Map<string, Set<string>>();
  private readonly audit: TransactionAuditTrail;
  private readonly events: TransactionSearchEvents;
  private readonly maxIndexed: number;

  constructor(options: TransactionSearchIndexOptions) {
    if (typeof options?.accountId !== 'string' || !ID.test(options.accountId)) fail('INVALID_TRANSACTION', 'accountId is invalid');
    this.accountId = options.accountId;
    this.events = options.events ?? createTransactionSearchEvents(() => {});
    this.maxIndexed = options.maxIndexed ?? DEFAULT_MAX_INDEXED;
    this.audit = new TransactionAuditTrail({
      signer: options.signer,
      ...(options.now ? { now: options.now } : {}),
      ...(options.maxAuditEntries ? { maxEntries: options.maxAuditEntries } : {}),
    });
  }

  get size(): number {
    return this.records.size;
  }

  get(id: string): IndexedTransaction | undefined {
    const record = this.records.get(id);
    return record ? { ...record } : undefined;
  }

  /** Add or replace one transaction. Returns false when nothing changed. */
  async upsert(input: unknown): Promise<boolean> {
    const record = this.validateOwned(input);
    const existing = this.records.get(record.id);
    if (existing && sameRecord(existing, record)) {
      this.events.emit({ name: 'transaction_search.unchanged', transactionId: record.id });
      return false;
    }
    if (!existing && this.records.size >= this.maxIndexed) {
      this.reject('index_full');
      fail('INDEX_FULL', `index holds at most ${this.maxIndexed} transactions`);
    }
    // Sign first: a change that cannot be audited is not applied.
    await this.record('upsert', record.id, 1);
    this.put(record);
    this.events.emit({ name: 'transaction_search.indexed', transactionId: record.id, replaced: Boolean(existing) });
    return true;
  }

  async remove(id: string): Promise<void> {
    if (!this.records.has(id)) {
      this.reject('not_found');
      fail('NOT_FOUND', `transaction ${id} is not indexed`);
    }
    await this.record('remove', id, 1);
    this.drop(id);
    this.events.emit({ name: 'transaction_search.removed', transactionId: id });
  }

  /** Replace the whole index from a server snapshot. Nothing changes if any record is invalid. */
  async rebuild(inputs: readonly unknown[]): Promise<void> {
    if (!Array.isArray(inputs) || inputs.length > this.maxIndexed) {
      this.reject('index_full');
      fail('INDEX_FULL', `index holds at most ${this.maxIndexed} transactions`);
    }
    const validated = inputs.map((input) => this.validateOwned(input));
    const unique = new Set(validated.map((record) => record.id)).size;
    await this.record('rebuild', '*', unique);
    this.records.clear();
    this.postings.clear();
    this.tokensById.clear();
    for (const record of validated) this.put(record);
    this.events.emit({ name: 'transaction_search.rebuilt', count: this.records.size });
  }

  async search(input: TransactionSearchQuery, context: SearchContext): Promise<TransactionSearchPage> {
    if (context?.viewerAccountId !== this.accountId) {
      this.reject('not_authorized');
      fail('NOT_AUTHORIZED', 'only the account owner can search this index');
    }
    let query: NormalizedQuery;
    try {
      query = normalizeQuery(input);
    } catch (err) {
      this.reject('invalid_query');
      throw err;
    }
    const queryDigest = await sha256Hex(canonicalQuery(query));
    let offset = 0;
    if (input.cursor !== undefined) {
      try {
        offset = decodeCursor(input.cursor, queryDigest);
      } catch (err) {
        this.reject('invalid_cursor');
        throw err;
      }
    }

    const matches = this.candidates(query.tokens)
      .map((id) => this.records.get(id)!)
      .filter((record) => this.matchesFilters(record, query))
      .sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? 1 : -1));
    const page = matches.slice(offset, offset + query.limit).map((record) => ({ ...record }));
    const nextOffset = offset + page.length;
    const entry = await this.record('search', queryDigest, matches.length);
    this.events.emit({
      name: 'transaction_search.searched',
      terms: query.tokens.length,
      results: matches.length,
      page: Math.floor(offset / query.limit) + 1,
    });
    return {
      results: page,
      total: matches.length,
      nextCursor: nextOffset < matches.length ? encodeCursor(queryDigest, nextOffset) : null,
      queryDigest,
      auditSeq: entry.seq,
    };
  }

  auditEntries(): TransactionAuditEntry[] {
    return this.audit.entries();
  }

  auditAnchorDigest(): string {
    return this.audit.anchorDigest();
  }

  /** Hand audit entries to an uploader and drop them locally. */
  drainAudit(uptoSeq: number): TransactionAuditEntry[] {
    return this.audit.drain(uptoSeq);
  }

  verifyAudit(signers?: readonly TransactionAuditSigner[]): Promise<TransactionAuditVerification> {
    return this.audit.verify(signers);
  }

  private validateOwned(input: unknown): IndexedTransaction {
    let record: IndexedTransaction;
    try {
      record = validateIndexedTransaction(input);
    } catch (err) {
      this.reject('invalid_transaction');
      throw err;
    }
    if (record.accountId !== this.accountId) {
      this.reject('account_mismatch');
      fail('ACCOUNT_MISMATCH', 'transaction belongs to a different account');
    }
    return record;
  }

  private put(record: IndexedTransaction): void {
    if (this.records.has(record.id)) this.drop(record.id);
    const tokens = recordTokens(record);
    this.records.set(record.id, record);
    this.tokensById.set(record.id, tokens);
    for (const token of tokens) {
      let ids = this.postings.get(token);
      if (!ids) {
        ids = new Set();
        this.postings.set(token, ids);
      }
      ids.add(record.id);
    }
  }

  private drop(id: string): void {
    for (const token of this.tokensById.get(id) ?? []) {
      const ids = this.postings.get(token);
      ids?.delete(id);
      if (ids && ids.size === 0) this.postings.delete(token);
    }
    this.tokensById.delete(id);
    this.records.delete(id);
  }

  private candidates(tokens: readonly string[]): string[] {
    if (tokens.length === 0) return [...this.records.keys()];
    let result: string[] | undefined;
    for (const token of tokens) {
      const ids = new Set<string>();
      for (const [indexed, postings] of this.postings) {
        if (indexed.startsWith(token)) for (const id of postings) ids.add(id);
      }
      result = result === undefined ? [...ids] : result.filter((id: string) => ids.has(id));
      if (result.length === 0) break;
    }
    return result ?? [];
  }

  private matchesFilters(record: IndexedTransaction, query: NormalizedQuery): boolean {
    if (query.status && record.status !== query.status) return false;
    if (query.direction && record.direction !== query.direction) return false;
    if (query.asset && record.asset !== query.asset) return false;
    const amount = BigInt(record.amountMinor);
    if (query.minAmountMinor !== undefined && amount < query.minAmountMinor) return false;
    if (query.maxAmountMinor !== undefined && amount > query.maxAmountMinor) return false;
    const created = Date.parse(record.createdAt);
    if (query.from !== undefined && created < query.from) return false;
    if (query.to !== undefined && created >= query.to) return false;
    return true;
  }

  private async record(action: 'upsert' | 'remove' | 'rebuild' | 'search', subject: string, count: number): Promise<TransactionAuditEntry> {
    try {
      return await this.audit.append(action, this.accountId, subject, count);
    } catch {
      this.reject('audit_failed');
      fail('AUDIT_FAILED', 'the audit entry could not be signed');
    }
  }

  private reject(reason: string): void {
    this.events.emit({ name: 'transaction_search.rejected', reason });
  }
}
