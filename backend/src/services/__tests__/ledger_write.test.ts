import { describe, expect, it, vi } from 'vitest';
import {
  InMemoryLedgerStore,
  InMemoryNonceStore,
  LEDGER_NONCE_TTL_MS,
  LedgerWriteError,
  LedgerWriteService,
  MAX_OUTSTANDING_NONCES_PER_PRINCIPAL,
  ledgerPayloadDigest,
  parseLedgerWriteRequest,
  toLedgerHttpResult,
  type LedgerWriteEvent,
  type LedgerStore,
} from '../ledger_write.js';

const T0 = Date.parse('2026-12-18T10:00:00Z');

function setup(overrides: { ledger?: LedgerStore } = {}) {
  let now = T0;
  const events: LedgerWriteEvent[] = [];
  const ledger = new InMemoryLedgerStore();
  const service = new LedgerWriteService({
    nonces: new InMemoryNonceStore(),
    ledger: overrides.ledger ?? ledger,
    now: () => now,
    onEvent: (event) => events.push(event),
  });
  return {
    service,
    ledger,
    events,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const write = (nonce: string, extra: Record<string, unknown> = {}) => ({
  nonce,
  accountId: 'acct_merchant-1',
  direction: 'credit',
  amountMinor: '125000',
  currency: 'USDC',
  reference: 'invoice INV-1042',
  ...extra,
});

async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ name: 'LedgerWriteError', code });
}

describe('LedgerWriteService', () => {
  it('writes exactly one entry for a fresh nonce bound to the caller', async () => {
    const { service, ledger, events } = setup();
    const { nonce, expiresAt } = await service.issueNonce('user-1');
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(expiresAt)).toBe(T0 + LEDGER_NONCE_TTL_MS);

    const entry = await service.write('user-1', write(nonce));
    expect(entry).toMatchObject({ principalId: 'user-1', amountMinor: '125000', nonce });
    expect(entry.payloadDigest).toBe(ledgerPayloadDigest('user-1', parseLedgerWriteRequest(write(nonce))));
    expect(ledger.entries).toEqual([entry]);
    expect(events.map((e) => e.name)).toEqual(['ledger_write.nonce_issued', 'ledger_write.written']);
  });

  it('blocks a replay of the same write and returns the original entry id', async () => {
    const { service, ledger } = setup();
    const { nonce } = await service.issueNonce('user-1');
    const entry = await service.write('user-1', write(nonce));

    const replay = service.write('user-1', write(nonce));
    await expect(replay).rejects.toMatchObject({ code: 'NONCE_REPLAYED', entryId: entry.entryId });
    expect(ledger.entries).toHaveLength(1);
    expect(service.snapshot()['ledger_write.replay_blocked.duplicate']).toBe(1);
  });

  it('treats a spent nonce on a different payload as tampering', async () => {
    const { service, ledger } = setup();
    const { nonce } = await service.issueNonce('user-1');
    await service.write('user-1', write(nonce));

    const tampered = service.write('user-1', write(nonce, { amountMinor: '999999999' }));
    await expect(tampered).rejects.toMatchObject({ code: 'NONCE_REPLAYED', entryId: undefined });
    expect(ledger.entries).toHaveLength(1);
    expect(service.snapshot()['ledger_write.replay_blocked.payload_mismatch']).toBe(1);
  });

  it('allows only one of two concurrent writes with the same nonce', async () => {
    const { service, ledger } = setup();
    const { nonce } = await service.issueNonce('user-1');
    const results = await Promise.allSettled([
      service.write('user-1', write(nonce)),
      service.write('user-1', write(nonce)),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(ledger.entries).toHaveLength(1);
  });

  it('rejects a nonce issued to another principal and burns it', async () => {
    const { service, ledger } = setup();
    const { nonce } = await service.issueNonce('user-1');
    await expectCode(service.write('user-2', write(nonce)), 'NONCE_PRINCIPAL_MISMATCH');
    // Single-use regardless of outcome: the rightful owner now needs a new nonce.
    await expectCode(service.write('user-1', write(nonce)), 'NONCE_REPLAYED');
    expect(ledger.entries).toHaveLength(0);
  });

  it('rejects unknown and expired nonces', async () => {
    const { service, advance } = setup();
    await expectCode(service.write('user-1', write('A'.repeat(43))), 'NONCE_UNKNOWN');

    const { nonce } = await service.issueNonce('user-1');
    advance(LEDGER_NONCE_TTL_MS + 1);
    // Once expired, the nonce is swept and indistinguishable from one never issued.
    await expectCode(service.write('user-1', write(nonce)), 'NONCE_UNKNOWN');
  });

  it('rejects a nonce at the exact expiry instant', async () => {
    const { service, advance } = setup();
    const { nonce } = await service.issueNonce('user-1');
    advance(LEDGER_NONCE_TTL_MS - 1);
    const store = (service as unknown as { deps: { nonces: InMemoryNonceStore } }).deps.nonces;
    // Consume at the boundary: the store still holds it, the service must refuse it.
    vi.spyOn(store, 'consume').mockImplementationOnce(async () => ({
      kind: 'consumed',
      record: { nonce, principalId: 'user-1', issuedAt: T0, expiresAt: T0 + LEDGER_NONCE_TTL_MS - 1 },
    }));
    await expectCode(service.write('user-1', write(nonce)), 'NONCE_EXPIRED');
  });

  it('caps outstanding nonces per principal', async () => {
    const { service, advance } = setup();
    for (let i = 0; i < MAX_OUTSTANDING_NONCES_PER_PRINCIPAL; i++) await service.issueNonce('user-1');
    await expectCode(service.issueNonce('user-1'), 'NONCE_LIMIT');
    // Other principals are unaffected, and expiry frees the slots.
    await expect(service.issueNonce('user-2')).resolves.toHaveProperty('nonce');
    advance(LEDGER_NONCE_TTL_MS);
    await expect(service.issueNonce('user-1')).resolves.toHaveProperty('nonce');
  });

  it('requires an authenticated principal', async () => {
    const { service } = setup();
    await expectCode(service.issueNonce(null), 'UNAUTHENTICATED');
    await expectCode(service.issueNonce(''), 'UNAUTHENTICATED');
    await expectCode(service.write(undefined, write('A'.repeat(43))), 'UNAUTHENTICATED');
  });

  it('keeps the nonce spent when the ledger append fails', async () => {
    const failing: LedgerStore = { append: vi.fn().mockRejectedValue(new Error('db down')) };
    const { service } = setup({ ledger: failing });
    const { nonce } = await service.issueNonce('user-1');
    await expectCode(service.write('user-1', write(nonce)), 'LEDGER_UNAVAILABLE');
    await expect(service.write('user-1', write(nonce))).rejects.toMatchObject({
      code: 'NONCE_REPLAYED',
      entryId: undefined,
    });
    expect(failing.append).toHaveBeenCalledTimes(1);
  });

  it('validates the payload before spending the nonce', async () => {
    const { service, ledger } = setup();
    const { nonce } = await service.issueNonce('user-1');
    await expectCode(service.write('user-1', write(nonce, { amountMinor: '-5' })), 'INVALID_REQUEST');
    // The nonce survived the bad request.
    await expect(service.write('user-1', write(nonce))).resolves.toHaveProperty('entryId');
    expect(ledger.entries).toHaveLength(1);
  });

  it('never lets an observability sink break a write', async () => {
    const service = new LedgerWriteService({
      nonces: new InMemoryNonceStore(),
      ledger: new InMemoryLedgerStore(),
      onEvent: () => {
        throw new Error('sink down');
      },
    });
    const { nonce } = await service.issueNonce('user-1');
    await expect(service.write('user-1', write(nonce))).resolves.toHaveProperty('entryId');
  });
});

describe('parseLedgerWriteRequest', () => {
  const nonce = 'n'.repeat(43);

  it.each([
    ['a non-object body', 'oops'],
    ['an array body', []],
    ['an unknown field', write(nonce, { admin: true })],
    ['a prototype-polluting key', JSON.parse(`{"__proto__":{"x":1},"nonce":"${nonce}"}`)],
    ['a short nonce', write('abc')],
    ['a nonce with padding', write(`${'a'.repeat(42)}=`)],
    ['an empty account', write(nonce, { accountId: '' })],
    ['an account with spaces', write(nonce, { accountId: 'acct 1' })],
    ['an unknown direction', write(nonce, { direction: 'transfer' })],
    ['a numeric amount', write(nonce, { amountMinor: 125000 })],
    ['a zero amount', write(nonce, { amountMinor: '0' })],
    ['a leading-zero amount', write(nonce, { amountMinor: '0125' })],
    ['a fractional amount', write(nonce, { amountMinor: '12.5' })],
    ['an amount above i64', write(nonce, { amountMinor: '9223372036854775808' })],
    ['a lower-case currency', write(nonce, { currency: 'usd' })],
    ['an empty reference', write(nonce, { reference: '   ' })],
    ['a control character in the reference', write(nonce, { reference: 'inv\u0000' })],
    ['a bidi override in the reference', write(nonce, { reference: 'inv\u202e1' })],
    ['an oversized reference', write(nonce, { reference: 'r'.repeat(129) })],
  ])('rejects %s', (_label, body) => {
    expect(() => parseLedgerWriteRequest(body)).toThrow(LedgerWriteError);
  });

  it('accepts the largest i64 amount', () => {
    expect(parseLedgerWriteRequest(write(nonce, { amountMinor: '9223372036854775807' })).amountMinor).toBe(
      '9223372036854775807',
    );
  });

  it('never throws anything but LedgerWriteError on random input (fuzz)', () => {
    let seed = 0x1830;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const alphabet = 'aZ09_-:. \u0000\u202e€{}"';
    const randomString = () =>
      Array.from({ length: Math.floor(rand() * 70) }, () => alphabet[Math.floor(rand() * alphabet.length)]).join('');
    const randomValue = (): unknown => {
      const pick = Math.floor(rand() * 6);
      if (pick === 0) return randomString();
      if (pick === 1) return Math.floor(rand() * 1e12) - 5e11;
      if (pick === 2) return null;
      if (pick === 3) return [randomString()];
      if (pick === 4) return { nested: randomString() };
      return rand() > 0.5;
    };
    const fields = ['nonce', 'accountId', 'direction', 'amountMinor', 'currency', 'reference'];

    for (let i = 0; i < 2000; i++) {
      const body: Record<string, unknown> = write(nonce);
      const field = fields[Math.floor(rand() * fields.length)];
      body[field] = randomValue();
      try {
        const parsed = parseLedgerWriteRequest(body);
        // Anything accepted must satisfy every invariant the ledger relies on.
        expect(BigInt(parsed.amountMinor) > 0n).toBe(true);
        expect(parsed.reference.length).toBeLessThanOrEqual(128);
      } catch (error) {
        expect(error).toBeInstanceOf(LedgerWriteError);
      }
    }
  });
});

describe('toLedgerHttpResult', () => {
  it('maps success and every error code to an HTTP status', async () => {
    await expect(toLedgerHttpResult(async () => ({ id: 1 }), 201)).resolves.toEqual({
      status: 201,
      body: { data: { id: 1 } },
    });
    const replay = await toLedgerHttpResult(async () => {
      throw new LedgerWriteError('NONCE_REPLAYED', 'dup', 'entry-1');
    }, 201);
    expect(replay).toEqual({
      status: 409,
      body: { error: { code: 'NONCE_REPLAYED', message: 'dup', entryId: 'entry-1' } },
    });
    const crash = await toLedgerHttpResult(async () => {
      throw new Error('boom');
    }, 201);
    expect(crash.status).toBe(500);
  });
});
