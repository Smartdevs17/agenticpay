/**
 * Portal client for ledger writes behind the nonce-bound replay guard (#1830).
 *
 * Every write spends a fresh, server-issued nonce that is bound to the
 * operator's session. The client never reuses a nonce and never invents one,
 * so a captured request cannot be replayed and a retried request cannot be
 * applied twice.
 *
 * Retry rules:
 *   - `NONCE_UNKNOWN` / `NONCE_EXPIRED`: nothing was written, so the client
 *     fetches one new nonce and tries once more.
 *   - `NONCE_REPLAYED` with an `entryId`: the write already landed (for example
 *     the first response was lost), so the client resolves with that id instead
 *     of writing again.
 *   - Anything else is surfaced to the caller unchanged.
 */

export type LedgerDirection = 'debit' | 'credit';

export interface LedgerWriteInput {
  accountId: string;
  direction: LedgerDirection;
  /** Positive integer amount in minor units, as a decimal string. */
  amountMinor: string;
  currency: string;
  reference: string;
}

export type LedgerWriteOutcome =
  | { status: 'written'; entryId: string; entry: Record<string, unknown> }
  | { status: 'already-written'; entryId: string };

export class LedgerWriteClientError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'LedgerWriteClientError';
  }
}

export interface LedgerWriteClientOptions {
  /** Base path of the ledger API. Defaults to the backend's `/api/v1/ledger`. */
  baseUrl?: string;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}

interface ErrorBody {
  error?: { code?: unknown; message?: unknown; entryId?: unknown };
}

interface ApiError {
  code: string;
  message: string;
  /** Empty unless the server reported an entry that was already written. */
  entryId: string;
}

type CallResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: number; error: ApiError };

const RETRYABLE_NONCE_ERRORS = new Set(['NONCE_UNKNOWN', 'NONCE_EXPIRED']);

async function call(
  url: string,
  body: unknown,
  options: LedgerWriteClientOptions,
): Promise<CallResult> {
  const response = await (options.fetcher ?? fetch)(url, {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: options.signal,
  });

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new LedgerWriteClientError('Ledger API returned an invalid response', response.status, 'INVALID_RESPONSE');
  }

  if (response.ok) {
    const data = (parsed as { data?: unknown } | null)?.data;
    if (typeof data !== 'object' || data === null) {
      throw new LedgerWriteClientError('Ledger API returned an invalid response', response.status, 'INVALID_RESPONSE');
    }
    return { ok: true, data: data as Record<string, unknown> };
  }

  const error = (parsed as ErrorBody | null)?.error;
  return {
    ok: false,
    status: response.status,
    error: {
      code: typeof error?.code === 'string' ? error.code : 'LEDGER_WRITE_FAILED',
      message: typeof error?.message === 'string' ? error.message : 'Ledger write failed',
      entryId: typeof error?.entryId === 'string' ? error.entryId : '',
    },
  };
}

async function fetchNonce(base: string, options: LedgerWriteClientOptions): Promise<string> {
  const result = await call(`${base}/nonces`, undefined, options);
  if (!result.ok) throw new LedgerWriteClientError(result.error.message, result.status, result.error.code);
  if (typeof result.data.nonce !== 'string') {
    throw new LedgerWriteClientError('Ledger API returned an invalid nonce', 502, 'INVALID_RESPONSE');
  }
  return result.data.nonce;
}

/** Submit one ledger entry, spending a fresh nonce. */
export async function writeLedgerEntry(
  input: LedgerWriteInput,
  options: LedgerWriteClientOptions = {},
): Promise<LedgerWriteOutcome> {
  const base = (options.baseUrl ?? '/api/v1/ledger').replace(/\/+$/, '');

  for (let attempt = 0; attempt < 2; attempt++) {
    const nonce = await fetchNonce(base, options);
    const result = await call(`${base}/entries`, { ...input, nonce }, options);
    if (result.ok) {
      return { status: 'written', entryId: String(result.data.entryId), entry: result.data };
    }
    if (result.error.code === 'NONCE_REPLAYED' && result.error.entryId) {
      return { status: 'already-written', entryId: result.error.entryId };
    }
    if (attempt === 0 && RETRYABLE_NONCE_ERRORS.has(result.error.code)) continue;
    throw new LedgerWriteClientError(result.error.message, result.status, result.error.code);
  }
  // Unreachable: the second attempt always returns or throws.
  throw new LedgerWriteClientError('Ledger write failed', 500, 'LEDGER_WRITE_FAILED');
}
