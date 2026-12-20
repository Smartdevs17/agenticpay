import { describe, expect, it } from 'vitest';
import {
  TRANSACTION_AUDIT_GENESIS_DIGEST,
  TransactionSearchError,
  TransactionSearchIndex,
  createHmacAuditSigner,
  createTransactionSearchEvents,
  tokenize,
  verifyTransactionAuditTrail,
  type IndexedTransaction,
  type TransactionAuditSigner,
} from './index';

const ACCOUNT = 'acct_1';
const KEY = new Uint8Array(32).fill(7);
const OTHER_KEY = new Uint8Array(32).fill(9);

function tx(id: string, overrides: Partial<IndexedTransaction> = {}): IndexedTransaction {
  return {
    id,
    accountId: ACCOUNT,
    direction: 'outgoing',
    counterparty: 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H',
    counterpartyName: 'Acme Studio',
    asset: 'USDC',
    amountMinor: '125000000',
    decimals: 7,
    memo: 'Invoice 42 logo design',
    status: 'completed',
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

async function setup(options: { signer?: TransactionAuditSigner; maxIndexed?: number } = {}) {
  const lines: string[] = [];
  const events = createTransactionSearchEvents((line) => lines.push(line));
  const signer = options.signer ?? (await createHmacAuditSigner('device-1', KEY));
  const index = new TransactionSearchIndex({
    accountId: ACCOUNT,
    signer,
    events,
    now: () => new Date('2026-12-19T00:00:00.000Z'),
    ...(options.maxIndexed ? { maxIndexed: options.maxIndexed } : {}),
  });
  return { index, signer, events, lines };
}

async function expectSearchError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => null,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(TransactionSearchError);
  expect((error as TransactionSearchError).code).toBe(code);
}

const viewer = { viewerAccountId: ACCOUNT };

describe('transaction search index', () => {
  it('finds transactions by prefix across memo, counterparty and asset with AND semantics', async () => {
    const { index } = await setup();
    await index.upsert(tx('tx_1'));
    await index.upsert(tx('tx_2', { memo: 'Coffee beans', counterpartyName: 'José Café', asset: 'XLM', createdAt: '2026-12-03T00:00:00.000Z' }));
    await index.upsert(tx('tx_3', { memo: 'Logo revisions', counterpartyName: 'Other Co', createdAt: '2026-12-02T00:00:00.000Z' }));

    expect((await index.search({ text: 'logo' }, viewer)).results.map((r) => r.id)).toEqual(['tx_3', 'tx_1']);
    expect((await index.search({ text: 'logo acme' }, viewer)).results.map((r) => r.id)).toEqual(['tx_1']);
    expect((await index.search({ text: 'jose' }, viewer)).results.map((r) => r.id)).toEqual(['tx_2']);
    expect((await index.search({ text: 'GBRPYH' }, viewer)).total).toBe(3);
    expect((await index.search({ text: 'nothing-like-this' }, viewer)).total).toBe(0);
    expect(tokenize('Invoice #42 — José')).toEqual(['invoice', '42', 'jose']);
  });

  it('applies status, direction, asset, amount and date filters', async () => {
    const { index } = await setup();
    await index.rebuild([
      tx('tx_1', { amountMinor: '100', status: 'pending' }),
      tx('tx_2', { amountMinor: '500', direction: 'incoming', createdAt: '2026-11-01T00:00:00.000Z' }),
      tx('tx_3', { amountMinor: '900', asset: 'xlm' }),
    ]);
    const ids = async (query: Record<string, unknown>) => (await index.search(query, viewer)).results.map((r) => r.id).sort();

    expect(await ids({ status: 'pending' })).toEqual(['tx_1']);
    expect(await ids({ direction: 'incoming' })).toEqual(['tx_2']);
    expect(await ids({ asset: 'XLM' })).toEqual(['tx_3']);
    expect(await ids({ minAmountMinor: '200', maxAmountMinor: '900' })).toEqual(['tx_2', 'tx_3']);
    expect(await ids({ from: '2026-11-15T00:00:00.000Z' })).toEqual(['tx_1', 'tx_3']);
    expect(await ids({ to: '2026-11-15T00:00:00.000Z' })).toEqual(['tx_2']);
    await expectSearchError(index.search({ minAmountMinor: '5', maxAmountMinor: '1' }, viewer), 'INVALID_QUERY');
    await expectSearchError(index.search({ minAmountMinor: '1.5' }, viewer), 'INVALID_QUERY');
    await expectSearchError(index.search({ limit: 1000 }, viewer), 'INVALID_QUERY');
  });

  it('pages with a cursor bound to the query', async () => {
    const { index } = await setup();
    for (let day = 1; day <= 5; day += 1) {
      await index.upsert(tx(`tx_${day}`, { createdAt: `2026-12-0${day}T00:00:00.000Z` }));
    }
    const first = await index.search({ text: 'invoice', limit: 2 }, viewer);
    expect(first.results.map((r) => r.id)).toEqual(['tx_5', 'tx_4']);
    expect(first.nextCursor).not.toBeNull();
    const second = await index.search({ text: 'invoice', limit: 2, cursor: first.nextCursor! }, viewer);
    expect(second.results.map((r) => r.id)).toEqual(['tx_3', 'tx_2']);
    const third = await index.search({ text: 'invoice', limit: 2, cursor: second.nextCursor! }, viewer);
    expect(third.results.map((r) => r.id)).toEqual(['tx_1']);
    expect(third.nextCursor).toBeNull();

    await expectSearchError(index.search({ text: 'logo', limit: 2, cursor: first.nextCursor! }, viewer), 'INVALID_CURSOR');
    await expectSearchError(index.search({ text: 'invoice', cursor: 'not a cursor!' }, viewer), 'INVALID_CURSOR');
  });

  it('only indexes and searches for the owning account', async () => {
    const { index, events } = await setup();
    await expectSearchError(index.upsert(tx('tx_foreign', { accountId: 'acct_2' })), 'ACCOUNT_MISMATCH');
    await expectSearchError(index.search({ text: 'invoice' }, { viewerAccountId: 'acct_2' }), 'NOT_AUTHORIZED');
    await expectSearchError(index.rebuild([tx('tx_1'), tx('tx_x', { accountId: 'acct_2' })]), 'ACCOUNT_MISMATCH');
    expect(index.size).toBe(0);
    expect(events.snapshot()).toMatchObject({
      'transaction_search.rejected.account_mismatch': 2,
      'transaction_search.rejected.not_authorized': 1,
    });
  });

  it('is idempotent on re-index, replaces changed records and removes them', async () => {
    const { index } = await setup();
    expect(await index.upsert(tx('tx_1'))).toBe(true);
    expect(await index.upsert(tx('tx_1'))).toBe(false);
    expect(index.auditEntries()).toHaveLength(1);

    expect(await index.upsert(tx('tx_1', { memo: 'Refund', status: 'failed' }))).toBe(true);
    expect((await index.search({ text: 'logo' }, viewer)).total).toBe(0);
    expect((await index.search({ text: 'refund' }, viewer)).total).toBe(1);

    await index.remove('tx_1');
    expect((await index.search({ text: 'refund' }, viewer)).total).toBe(0);
    await expectSearchError(index.remove('tx_1'), 'NOT_FOUND');
    await expectSearchError(index.upsert({ ...tx('tx_2'), amountMinor: 12.5 }), 'INVALID_TRANSACTION');
  });

  it('enforces the index capacity', async () => {
    const { index } = await setup({ maxIndexed: 1 });
    await index.upsert(tx('tx_1'));
    await expectSearchError(index.upsert(tx('tx_2')), 'INDEX_FULL');
    expect(await index.upsert(tx('tx_1', { memo: 'still fits' }))).toBe(true);
  });
});

describe('transaction search audit trail', () => {
  it('signs and chains every change and search, logging queries by digest only', async () => {
    const { index, signer, lines } = await setup();
    await index.upsert(tx('tx_1'));
    const page = await index.search({ text: 'Logo Design' }, viewer);
    await index.remove('tx_1');

    const entries = index.auditEntries();
    expect(entries.map((e) => [e.seq, e.action])).toEqual([
      [1, 'upsert'],
      [2, 'search'],
      [3, 'remove'],
    ]);
    expect(entries[0].previousDigest).toBe(TRANSACTION_AUDIT_GENESIS_DIGEST);
    expect(entries[1]).toMatchObject({ subject: page.queryDigest, count: 1, keyId: 'device-1' });
    expect(page.auditSeq).toBe(2);
    expect(JSON.stringify(entries)).not.toMatch(/logo/i);
    expect(lines.join('\n')).not.toMatch(/logo/i);
    expect(await index.verifyAudit()).toMatchObject({ valid: true, entries: 3 });
    expect(await verifyTransactionAuditTrail(entries, [signer])).toMatchObject({ valid: true });
  });

  it('detects edited, removed, reordered and forged entries', async () => {
    const { index, signer } = await setup();
    await index.upsert(tx('tx_1'));
    await index.upsert(tx('tx_2'));
    await index.search({ text: 'invoice' }, viewer);
    const entries = index.auditEntries();

    const edited = entries.map((e) => ({ ...e }));
    edited[2].count = 99;
    expect(await verifyTransactionAuditTrail(edited, [signer])).toEqual({ valid: false, seq: 3, reason: 'digest_mismatch' });

    expect(await verifyTransactionAuditTrail([entries[0], entries[2]], [signer])).toEqual({ valid: false, seq: 3, reason: 'sequence_gap' });
    expect(await verifyTransactionAuditTrail([entries[1], entries[0]], [signer])).toMatchObject({ valid: false, reason: 'chain_broken' });

    const forger = await createHmacAuditSigner('device-1', OTHER_KEY);
    const forged = entries.map((e) => ({ ...e }));
    forged[1].signature = await forger.sign(new TextEncoder().encode(forged[1].digest));
    expect(await verifyTransactionAuditTrail(forged, [signer])).toEqual({ valid: false, seq: 2, reason: 'bad_signature' });

    const unknown = entries.map((e) => ({ ...e, keyId: 'device-9' }));
    expect(await verifyTransactionAuditTrail(unknown, [signer])).toEqual({ valid: false, seq: 1, reason: 'unknown_key' });
  });

  it('verifies the remaining entries from the anchor after a drain', async () => {
    const { index, signer } = await setup();
    await index.upsert(tx('tx_1'));
    await index.upsert(tx('tx_2'));
    await index.upsert(tx('tx_3'));
    const shipped = index.drainAudit(2);
    expect(shipped.map((e) => e.seq)).toEqual([1, 2]);
    expect(index.auditAnchorDigest()).toBe(shipped[1].digest);
    expect(await index.verifyAudit()).toMatchObject({ valid: true, entries: 1 });
    expect(await verifyTransactionAuditTrail(index.auditEntries(), [signer])).toMatchObject({ valid: false, reason: 'chain_broken' });
  });

  it('does not apply a change when the audit entry cannot be signed, and keeps the chain usable', async () => {
    const real = await createHmacAuditSigner('device-1', KEY);
    let broken = true;
    const flaky: TransactionAuditSigner = {
      keyId: 'device-1',
      sign: async (message) => {
        if (broken) throw new Error('keystore locked');
        return real.sign(message);
      },
      verify: (message, signature) => real.verify(message, signature),
    };
    const { index } = await setup({ signer: flaky });
    await expectSearchError(index.upsert(tx('tx_1')), 'AUDIT_FAILED');
    expect(index.size).toBe(0);

    broken = false;
    await index.upsert(tx('tx_1'));
    expect(index.size).toBe(1);
    expect(index.auditEntries().map((e) => e.seq)).toEqual([1]);
    expect(await index.verifyAudit([real])).toMatchObject({ valid: true });
  });

  it('serialises concurrent appends into one ordered chain', async () => {
    const { index } = await setup();
    await Promise.all([1, 2, 3, 4].map((n) => index.upsert(tx(`tx_${n}`))));
    expect(index.auditEntries().map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(await index.verifyAudit()).toMatchObject({ valid: true, entries: 4 });
  });

  it('refuses weak audit keys', async () => {
    await expect(createHmacAuditSigner('device-1', new Uint8Array(8))).rejects.toThrow(/at least 32 bytes/);
    await expect(createHmacAuditSigner('bad key id', KEY)).rejects.toThrow(/keyId/);
  });
});
