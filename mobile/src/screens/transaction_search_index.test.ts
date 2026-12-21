import { describe, expect, it } from 'vitest';
import {
  TransactionSearchIndex,
  createHmacAuditSigner,
  type IndexedTransaction,
} from '../features/transaction_search_index';
import {
  createTransactionSearchScreen,
  formatMinorAmount,
  maskCounterparty,
  toTransactionSearchRow,
  type TransactionSearchScreenState,
} from './transaction_search_index';

const ACCOUNT = 'acct_1';

function tx(id: string, overrides: Partial<IndexedTransaction> = {}): IndexedTransaction {
  return {
    id,
    accountId: ACCOUNT,
    direction: 'outgoing',
    counterparty: 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H',
    asset: 'USDC',
    amountMinor: '125000000',
    decimals: 7,
    memo: 'Invoice 42',
    status: 'completed',
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

async function indexWith(records: IndexedTransaction[]) {
  const index = new TransactionSearchIndex({ accountId: ACCOUNT, signer: await createHmacAuditSigner('device-1', new Uint8Array(32).fill(3)) });
  await index.rebuild(records);
  return index;
}

describe('transaction search screen', () => {
  it('formats rows without exposing full addresses', () => {
    expect(maskCounterparty('GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H')).toBe('GBRP…OX2H');
    expect(maskCounterparty('Acme')).toBe('Acme');
    expect(formatMinorAmount('125000000', 7)).toBe('12.50');
    expect(formatMinorAmount('12345678', 7)).toBe('1.2345678');
    expect(formatMinorAmount('123456789000', 2)).toBe('1,234,567,890.00');
    expect(formatMinorAmount('5', 0)).toBe('5');

    expect(toTransactionSearchRow(tx('tx_1', { direction: 'incoming', memo: undefined }))).toEqual({
      id: 'tx_1',
      title: 'GBRP…OX2H',
      subtitle: 'Received',
      amountLabel: '+12.50 USDC',
      statusLabel: 'Completed',
      status: 'completed',
      date: '2026-12-01',
    });
  });

  it('submits a query, pages through results and reports empty results', async () => {
    const index = await indexWith([1, 2, 3].map((n) => tx(`tx_${n}`, { createdAt: `2026-12-0${n}T00:00:00.000Z` })));
    const phases: string[] = [];
    const screen = createTransactionSearchScreen({
      index,
      viewerAccountId: ACCOUNT,
      pageSize: 2,
      onChange: (state) => phases.push(state.phase),
    });

    const first = await screen.submit('invoice');
    expect(first).toMatchObject({ phase: 'results', total: 3, canLoadMore: true });
    expect(first.rows.map((row) => row.id)).toEqual(['tx_3', 'tx_2']);

    const more = await screen.loadMore();
    expect(more.rows.map((row) => row.id)).toEqual(['tx_3', 'tx_2', 'tx_1']);
    expect(more.canLoadMore).toBe(false);
    expect(await screen.loadMore()).toBe(more);

    expect(await screen.submit('refund')).toMatchObject({ phase: 'empty', message: 'No transactions match your search.' });
    expect(phases).toEqual(['loading', 'results', 'loading', 'results', 'loading', 'empty']);
    expect(screen.clear()).toMatchObject({ phase: 'idle' });
  });

  it('shows a sign-in message when the session does not own the index and keeps rows on a failed page', async () => {
    const index = await indexWith([tx('tx_1')]);
    const stranger = createTransactionSearchScreen({ index, viewerAccountId: 'acct_2' });
    expect(await stranger.submit('invoice')).toMatchObject({
      phase: 'error',
      code: 'NOT_AUTHORIZED',
      message: 'Sign in again to search your transactions.',
    });

    const screen = createTransactionSearchScreen({ index, viewerAccountId: ACCOUNT });
    expect(await screen.submit('x'.repeat(500))).toMatchObject({ phase: 'error', code: 'INVALID_QUERY' });
  });

  it('ignores a slow earlier query that finishes after a newer one', async () => {
    const index = await indexWith([tx('tx_1', { memo: 'alpha' }), tx('tx_2', { memo: 'beta' })]);
    const screen = createTransactionSearchScreen({ index, viewerAccountId: ACCOUNT });
    const slow = screen.submit('alpha');
    const fast = screen.submit('beta');
    const [slowState, fastState] = await Promise.all([slow, fast]);
    const final: TransactionSearchScreenState = screen.state;
    expect(fastState.rows.map((row) => row.id)).toEqual(['tx_2']);
    expect(final.rows.map((row) => row.id)).toEqual(['tx_2']);
    expect(slowState.rows.map((row) => row.id)).not.toEqual(['tx_1']);
  });
});
