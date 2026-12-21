/**
 * Transaction search screen model (#1748).
 *
 * Drives the search screen from the on-device `TransactionSearchIndex`:
 * submits queries for the signed-in account, pages with the index cursor and
 * turns results into display-safe rows (masked counterparty address, signed
 * amount label, status badge). A slow earlier query never overwrites the
 * results of a newer one. Errors become a user-facing message plus the code.
 */
import {
  TransactionSearchError,
  type IndexedTransaction,
  type TransactionSearchIndex,
  type TransactionSearchQuery,
  type TransactionStatus,
} from '../features/transaction_search_index';

export type TransactionSearchFilters = Omit<TransactionSearchQuery, 'text' | 'cursor' | 'limit'>;

export interface TransactionSearchRow {
  id: string;
  title: string;
  subtitle: string;
  amountLabel: string;
  statusLabel: string;
  status: TransactionStatus;
  date: string;
}

export type TransactionSearchScreenState =
  | { phase: 'idle'; rows: []; total: 0; canLoadMore: false }
  | { phase: 'loading'; rows: TransactionSearchRow[]; total: number; canLoadMore: false; query: string }
  | { phase: 'results'; rows: TransactionSearchRow[]; total: number; canLoadMore: boolean; query: string }
  | { phase: 'empty'; rows: []; total: 0; canLoadMore: false; query: string; message: string }
  | { phase: 'error'; rows: TransactionSearchRow[]; total: number; canLoadMore: false; query: string; code: string; message: string };

const STATUS_LABELS: Record<TransactionStatus, string> = {
  pending: 'Pending',
  completed: 'Completed',
  failed: 'Failed',
};

const ERROR_MESSAGES: Record<string, string> = {
  INVALID_QUERY: 'Check your search terms and filters.',
  INVALID_CURSOR: 'Search changed. Pull to refresh.',
  NOT_AUTHORIZED: 'Sign in again to search your transactions.',
  AUDIT_FAILED: 'Search is unavailable right now. Try again.',
};

/** `GABC…WXYZ` for long addresses; short names are shown as they are. */
export function maskCounterparty(value: string): string {
  return value.length > 12 ? `${value.slice(0, 4)}…${value.slice(-4)}` : value;
}

/** Exact decimal formatting from minor units, without floating point. */
export function formatMinorAmount(amountMinor: string, decimals: number, maxFractionDigits = 2): string {
  const padded = amountMinor.padStart(decimals + 1, '0');
  const whole = decimals === 0 ? padded : padded.slice(0, -decimals);
  let fraction = decimals === 0 ? '' : padded.slice(-decimals);
  fraction = fraction.replace(/0+$/, '');
  if (fraction.length < 2 && decimals >= 2) fraction = fraction.padEnd(2, '0');
  if (fraction.length > maxFractionDigits && fraction.slice(maxFractionDigits).replace(/0/g, '') === '') {
    fraction = fraction.slice(0, maxFractionDigits);
  }
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fraction ? `${grouped}.${fraction}` : grouped;
}

export function toTransactionSearchRow(record: IndexedTransaction): TransactionSearchRow {
  const sign = record.direction === 'incoming' ? '+' : '-';
  const memo = record.memo?.trim();
  return {
    id: record.id,
    title: record.counterpartyName?.trim() || maskCounterparty(record.counterparty),
    subtitle: memo ? (memo.length > 60 ? `${memo.slice(0, 59)}…` : memo) : record.direction === 'incoming' ? 'Received' : 'Sent',
    amountLabel: `${sign}${formatMinorAmount(record.amountMinor, record.decimals)} ${record.asset}`,
    statusLabel: STATUS_LABELS[record.status],
    status: record.status,
    date: record.createdAt.slice(0, 10),
  };
}

export interface TransactionSearchScreenOptions {
  index: TransactionSearchIndex;
  viewerAccountId: string;
  pageSize?: number;
  onChange?: (state: TransactionSearchScreenState) => void;
}

export interface TransactionSearchScreen {
  readonly state: TransactionSearchScreenState;
  submit(text: string, filters?: TransactionSearchFilters): Promise<TransactionSearchScreenState>;
  loadMore(): Promise<TransactionSearchScreenState>;
  clear(): TransactionSearchScreenState;
}

const IDLE: TransactionSearchScreenState = { phase: 'idle', rows: [], total: 0, canLoadMore: false };

export function createTransactionSearchScreen(options: TransactionSearchScreenOptions): TransactionSearchScreen {
  let state: TransactionSearchScreenState = IDLE;
  let generation = 0;
  let current: { text: string; filters: TransactionSearchFilters; cursor: string | null } | null = null;

  const set = (next: TransactionSearchScreenState) => {
    state = next;
    options.onChange?.(state);
    return state;
  };

  const run = async (append: boolean): Promise<TransactionSearchScreenState> => {
    if (!current) return state;
    const ticket = ++generation;
    const query = current.text;
    const previousRows = append ? state.rows : [];
    set({ phase: 'loading', rows: previousRows, total: append ? state.total : 0, canLoadMore: false, query });
    try {
      const page = await options.index.search(
        {
          ...current.filters,
          text: current.text,
          ...(options.pageSize ? { limit: options.pageSize } : {}),
          ...(append && current.cursor ? { cursor: current.cursor } : {}),
        },
        { viewerAccountId: options.viewerAccountId },
      );
      if (ticket !== generation) return state;
      current.cursor = page.nextCursor;
      const rows = [...previousRows, ...page.results.map(toTransactionSearchRow)];
      if (rows.length === 0) {
        return set({ phase: 'empty', rows: [], total: 0, canLoadMore: false, query, message: 'No transactions match your search.' });
      }
      return set({ phase: 'results', rows, total: page.total, canLoadMore: page.nextCursor !== null, query });
    } catch (err) {
      if (ticket !== generation) return state;
      const code = err instanceof TransactionSearchError ? err.code : 'UNKNOWN';
      return set({
        phase: 'error',
        rows: previousRows,
        total: previousRows.length,
        canLoadMore: false,
        query,
        code,
        message: ERROR_MESSAGES[code] ?? 'Something went wrong. Try again.',
      });
    }
  };

  return {
    get state() {
      return state;
    },
    submit(text, filters = {}) {
      current = { text, filters, cursor: null };
      return run(false);
    },
    loadMore() {
      if (state.phase !== 'results' || !state.canLoadMore) return Promise.resolve(state);
      return run(true);
    },
    clear() {
      generation += 1;
      current = null;
      return set(IDLE);
    },
  };
}
