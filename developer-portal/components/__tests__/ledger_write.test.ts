import { describe, expect, it, vi } from 'vitest';
import { LedgerWriteClientError, writeLedgerEntry, type LedgerWriteInput } from '../ledger_write';

const input: LedgerWriteInput = {
  accountId: 'acct-1',
  direction: 'credit',
  amountMinor: '2500',
  currency: 'USDC',
  reference: 'invoice 9',
};

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const nonce = (n: string) => json(201, { data: { nonce: n, expiresAt: '2026-12-18T10:02:00Z' } });

function bodyOf(fetcher: ReturnType<typeof vi.fn>, call: number) {
  return JSON.parse(String(fetcher.mock.calls[call][1].body));
}

describe('writeLedgerEntry', () => {
  it('spends a fresh server nonce on the write', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(nonce('nonce-1'))
      .mockResolvedValueOnce(json(201, { data: { entryId: 'entry-1', amountMinor: '2500' } }));

    await expect(writeLedgerEntry(input, { fetcher })).resolves.toEqual({
      status: 'written',
      entryId: 'entry-1',
      entry: { entryId: 'entry-1', amountMinor: '2500' },
    });
    expect(fetcher.mock.calls.map((c) => c[0])).toEqual(['/api/v1/ledger/nonces', '/api/v1/ledger/entries']);
    expect(fetcher.mock.calls[1][1]).toMatchObject({ method: 'POST', credentials: 'include', cache: 'no-store' });
    expect(bodyOf(fetcher, 1)).toEqual({ ...input, nonce: 'nonce-1' });
  });

  it('retries once with a new nonce when the first one expired', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(nonce('nonce-1'))
      .mockResolvedValueOnce(json(409, { error: { code: 'NONCE_EXPIRED', message: 'expired' } }))
      .mockResolvedValueOnce(nonce('nonce-2'))
      .mockResolvedValueOnce(json(201, { data: { entryId: 'entry-2' } }));

    await expect(writeLedgerEntry(input, { fetcher, baseUrl: 'https://api.test/api/v1/ledger/' })).resolves.toMatchObject({
      entryId: 'entry-2',
    });
    expect(bodyOf(fetcher, 3).nonce).toBe('nonce-2');
    expect(fetcher.mock.calls[0][0]).toBe('https://api.test/api/v1/ledger/nonces');
  });

  it('does not loop when nonces keep failing', async () => {
    const expired = () => json(409, { error: { code: 'NONCE_UNKNOWN', message: 'unknown' } });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(nonce('a'))
      .mockResolvedValueOnce(expired())
      .mockResolvedValueOnce(nonce('b'))
      .mockResolvedValueOnce(expired());

    await expect(writeLedgerEntry(input, { fetcher })).rejects.toMatchObject({ code: 'NONCE_UNKNOWN', status: 409 });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it('reports an already-written entry instead of writing again', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(nonce('nonce-1'))
      .mockResolvedValueOnce(json(409, { error: { code: 'NONCE_REPLAYED', message: 'dup', entryId: 'entry-1' } }));

    await expect(writeLedgerEntry(input, { fetcher })).resolves.toEqual({
      status: 'already-written',
      entryId: 'entry-1',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    [403, 'NONCE_PRINCIPAL_MISMATCH'],
    [400, 'INVALID_REQUEST'],
    [409, 'NONCE_REPLAYED'],
  ])('surfaces %i %s without retrying', async (status, code) => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(nonce('nonce-1'))
      .mockResolvedValueOnce(json(status, { error: { code, message: 'no' } }));

    const failure = writeLedgerEntry(input, { fetcher });
    await expect(failure).rejects.toBeInstanceOf(LedgerWriteClientError);
    await expect(failure).rejects.toMatchObject({ code, status });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('fails when the nonce endpoint refuses or returns garbage', async () => {
    const limited = vi.fn().mockResolvedValueOnce(json(429, { error: { code: 'NONCE_LIMIT', message: 'slow down' } }));
    await expect(writeLedgerEntry(input, { fetcher: limited })).rejects.toMatchObject({ code: 'NONCE_LIMIT' });

    const garbage = vi.fn().mockResolvedValueOnce(new Response('<html>', { status: 502 }));
    await expect(writeLedgerEntry(input, { fetcher: garbage })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });

    const noNonce = vi.fn().mockResolvedValueOnce(json(201, { data: {} }));
    await expect(writeLedgerEntry(input, { fetcher: noNonce })).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});
