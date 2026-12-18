import { describe, expect, it, vi } from 'vitest';
import {
  CAPABILITIES,
  CapabilityNegotiationError,
  MAX_BATCH_SIZE,
  capabilityNames,
  capabilityOfferDigest,
  capabilityOfferTypedData,
  keccak256,
  parseCapabilityOffer,
  parseSignature,
  planBatchPayout,
  signCapabilityOffer,
  toHex,
} from './capability_negotiation';

const NOW = 1_799_990_000;
const PAYER = '0xe05fcC23807536bEe418f142D19fa0d21BB0cfF7';
const PAYEE = '0x0376AAc07Ad725E01357B1725B5ceC61aE10473c';
const DOMAIN = { chainId: 31337, verifyingContract: '0x5615dEB798BB3E4dFa0139dFa1b3D433Cc23b72f' };
// Produced by `cast wallet sign --no-hash` over DIGEST with the payer key 0xA11CE; the
// Foundry suite accepts this exact signature on-chain (testAcceptsSignaturesProducedOffChain).
const DIGEST = '0x4f52b79755e897bc81685467069d601eea6867dc14abd4812d80ee38cca44087';
const PAYER_SIGNATURE =
  '0xeb72206e80a6717f325041569c2d322fbe16883e42833ea0ddd48df31dd372fb7f654fbc3ec804adec455dd52860126fd9601782287c936692dc8301ac9ec78a1c';
const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

const input = (overrides: Record<string, unknown> = {}) => ({
  escrowId: `0x${'11'.repeat(32)}`,
  payer: PAYER,
  payee: PAYEE,
  capabilities: ['partial_release', 'batch_payout'],
  maxBatchSize: 100,
  maxPayoutPerItem: '1000000000',
  nonce: 0,
  deadline: 1_800_000_000,
  ...overrides,
});

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(CapabilityNegotiationError);
    return (error as CapabilityNegotiationError).code;
  }
}

describe('keccak256', () => {
  const hash = (text: string) => toHex(keccak256(new TextEncoder().encode(text)));

  it('matches the Ethereum keccak-256 test vectors', () => {
    expect(hash('')).toBe('0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
    expect(hash('abc')).toBe('0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
    // 200 bytes spans two 136-byte blocks.
    expect(hash('a'.repeat(200))).toBe('0x96ea54061def936c4be90b518992fdc6f12f535068a256229aca54267b4d084d');
    // Exactly one block of input forces a whole padding block.
    expect(hash('a'.repeat(136))).toHaveLength(66);
  });
});

describe('capability offer encoding', () => {
  it('produces the digest the Solidity contract signs over', () => {
    const offer = parseCapabilityOffer(input(), NOW);
    expect(capabilityOfferDigest(offer, DOMAIN)).toBe(DIGEST);
  });

  it('binds the digest to every field and to the domain', () => {
    const base = capabilityOfferDigest(parseCapabilityOffer(input(), NOW), DOMAIN);
    const variants = [
      input({ nonce: 1 }),
      input({ maxBatchSize: 99 }),
      input({ maxPayoutPerItem: '1000000001' }),
      input({ capabilities: ['batch_payout'] }),
      input({ deadline: 1_800_000_001 }),
      input({ escrowId: `0x${'12'.repeat(32)}` }),
    ];
    for (const variant of variants) {
      expect(capabilityOfferDigest(parseCapabilityOffer(variant, NOW), DOMAIN)).not.toBe(base);
    }
    const offer = parseCapabilityOffer(input(), NOW);
    expect(capabilityOfferDigest(offer, { ...DOMAIN, chainId: 8453 })).not.toBe(base);
  });

  it('builds EIP-712 typed data for wallet signing', () => {
    const typed = capabilityOfferTypedData(parseCapabilityOffer(input(), NOW), DOMAIN);
    expect(typed.primaryType).toBe('CapabilityOffer');
    expect(typed.domain).toEqual({
      name: 'AgenticPayCapabilityNegotiation',
      version: '1',
      chainId: 31337n,
      verifyingContract: DOMAIN.verifyingContract.toLowerCase(),
    });
    expect(typed.types.CapabilityOffer.map((f) => f.name)).toEqual([
      'escrowId',
      'payer',
      'payee',
      'capabilities',
      'maxBatchSize',
      'maxPayoutPerItem',
      'nonce',
      'deadline',
    ]);
    expect(typed.message.capabilities).toBe(CAPABILITIES.partial_release | CAPABILITIES.batch_payout);
  });

  it('round-trips capability names', () => {
    expect(capabilityNames(CAPABILITIES.milestones | CAPABILITIES.arbitration)).toEqual(['milestones', 'arbitration']);
  });
});

describe('parseCapabilityOffer', () => {
  it.each([
    ['a non-object', 'offer', 'INVALID_OFFER'],
    ['an unexpected field', input({ owner: PAYER }), 'INVALID_OFFER'],
    ['a short escrow id', input({ escrowId: '0x11' }), 'INVALID_OFFER'],
    ['a zero escrow id', input({ escrowId: `0x${'00'.repeat(32)}` }), 'INVALID_OFFER'],
    ['a malformed payer', input({ payer: 'alice.eth' }), 'INVALID_OFFER'],
    ['a zero payee', input({ payee: `0x${'00'.repeat(20)}` }), 'INVALID_OFFER'],
    ['the same payer and payee (any case)', input({ payee: PAYER.toLowerCase() }), 'INVALID_OFFER'],
    ['no capabilities', input({ capabilities: [] }), 'INVALID_OFFER'],
    ['an unknown capability', input({ capabilities: ['batch_payout', 'mint'] }), 'UNSUPPORTED_CAPABILITY'],
    ['a prototype key as capability', input({ capabilities: ['__proto__'] }), 'UNSUPPORTED_CAPABILITY'],
    ['a duplicate capability', input({ capabilities: ['milestones', 'milestones'] }), 'INVALID_OFFER'],
    ['a batch size without batch_payout', input({ capabilities: ['milestones'] }), 'INVALID_BATCH_SIZE'],
    ['a zero batch size', input({ maxBatchSize: 0 }), 'INVALID_BATCH_SIZE'],
    ['an oversized batch', input({ maxBatchSize: MAX_BATCH_SIZE + 1 }), 'INVALID_BATCH_SIZE'],
    ['a batch size above uint16', input({ maxBatchSize: 70_000 }), 'INVALID_OFFER'],
    ['a fractional payout', input({ maxPayoutPerItem: 1.5 }), 'INVALID_OFFER'],
    ['a hex payout string', input({ maxPayoutPerItem: '0x10' }), 'INVALID_OFFER'],
    ['a zero payout', input({ maxPayoutPerItem: '0' }), 'INVALID_OFFER'],
    ['a payout above uint256', input({ maxPayoutPerItem: (1n << 256n).toString() }), 'INVALID_OFFER'],
    ['a negative nonce', input({ nonce: -1 }), 'INVALID_OFFER'],
    ['an expired deadline', input({ deadline: NOW }), 'OFFER_EXPIRED'],
    ['a deadline over a day out', input({ deadline: NOW + 86_401 }), 'OFFER_TOO_LONG_LIVED'],
  ])('rejects %s', (_label, offer, code) => {
    expect(codeOf(() => parseCapabilityOffer(offer, NOW))).toBe(code);
  });

  it('accepts bigint and decimal-string integers up to uint256', () => {
    const offer = parseCapabilityOffer(
      input({ maxPayoutPerItem: (1n << 256n) - 1n, nonce: '7', capabilities: ['milestones'], maxBatchSize: 0 }),
      NOW,
    );
    expect(offer.maxPayoutPerItem).toBe((1n << 256n) - 1n);
    expect(offer.nonce).toBe(7n);
    expect(offer.payer).toBe(PAYER.toLowerCase());
  });

  it('only ever accepts offers the contract would accept (fuzz)', () => {
    let seed = 0x1832;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const pick = <T>(values: readonly T[]) => values[Math.floor(rand() * values.length)];
    const names = [...Object.keys(CAPABILITIES), 'mint', '', 'constructor'];
    const numbers = [0, 1, -1, 99, 500, 501, 65_535, 70_000, 1.5, Number.MAX_SAFE_INTEGER, NaN];
    const fields: Record<string, () => unknown> = {
      escrowId: () => pick([`0x${'ab'.repeat(32)}`, `0x${'00'.repeat(32)}`, '0x12', 42, null, `0x${'zz'.repeat(32)}`]),
      payer: () => pick([PAYER, PAYEE, `0x${'00'.repeat(20)}`, '0xdeadbeef', undefined]),
      payee: () => pick([PAYEE, PAYER, PAYER.toUpperCase().replace('0X', '0x'), {}]),
      capabilities: () => Array.from({ length: Math.floor(rand() * 7) }, () => pick(names)),
      maxBatchSize: () => pick(numbers),
      maxPayoutPerItem: () => pick([...numbers, '0', '12', '1e9', ' 5', (1n << 256n).toString(), 10n]),
      nonce: () => pick([...numbers, '3', '-3', 2n ** 255n]),
      deadline: () => pick([NOW, NOW + 1, NOW + 86_400, NOW + 86_401, '1800000000', -5]),
    };

    let accepted = 0;
    for (let i = 0; i < 3000; i++) {
      const candidate = input();
      for (const [key, gen] of Object.entries(fields)) if (rand() < 0.35) (candidate as Record<string, unknown>)[key] = gen();
      try {
        const offer = parseCapabilityOffer(candidate, NOW);
        accepted += 1;
        // Invariants of CapabilityNegotiation._validate.
        expect(offer.capabilities).toBeGreaterThan(0);
        expect(offer.capabilities & ~0x1f).toBe(0);
        const batch = (offer.capabilities & CAPABILITIES.batch_payout) !== 0;
        expect(batch ? offer.maxBatchSize >= 1 && offer.maxBatchSize <= MAX_BATCH_SIZE : offer.maxBatchSize === 0).toBe(true);
        expect(offer.payer).not.toBe(offer.payee);
        expect(offer.maxPayoutPerItem > 0n && offer.maxPayoutPerItem < 1n << 256n).toBe(true);
        expect(offer.deadline > BigInt(NOW) && offer.deadline <= BigInt(NOW + 86_400)).toBe(true);
        expect(capabilityOfferDigest(offer, DOMAIN)).toMatch(/^0x[0-9a-f]{64}$/);
      } catch (error) {
        expect(error).toBeInstanceOf(CapabilityNegotiationError);
      }
    }
    // The generator must exercise the accepting path too, not only rejections.
    expect(accepted).toBeGreaterThan(50);
  });
});

describe('signatures', () => {
  it('accepts the canonical off-chain signature the contract accepts', () => {
    expect(parseSignature(PAYER_SIGNATURE)).toMatchObject({ v: 28, hex: PAYER_SIGNATURE });
  });

  it('rejects the malleable high-s twin and malformed signatures', () => {
    const r = PAYER_SIGNATURE.slice(2, 66);
    const s = BigInt(`0x${PAYER_SIGNATURE.slice(66, 130)}`);
    const twin = `0x${r}${(SECP256K1_ORDER - s).toString(16).padStart(64, '0')}1b`;
    expect(codeOf(() => parseSignature(twin))).toBe('INVALID_SIGNATURE');
    expect(codeOf(() => parseSignature(`${PAYER_SIGNATURE.slice(0, 130)}01`))).toBe('INVALID_SIGNATURE');
    expect(codeOf(() => parseSignature(`0x${'00'.repeat(64)}1b`))).toBe('INVALID_SIGNATURE');
    expect(codeOf(() => parseSignature(PAYER_SIGNATURE.slice(0, 120)))).toBe('INVALID_SIGNATURE');
    expect(codeOf(() => parseSignature(42))).toBe('INVALID_SIGNATURE');
  });

  it('collects a signature through the wallet and returns the digest', async () => {
    const offer = parseCapabilityOffer(input(), NOW);
    const signer = vi.fn().mockResolvedValue(PAYER_SIGNATURE);
    await expect(signCapabilityOffer(offer, DOMAIN, signer)).resolves.toEqual({
      digest: DIGEST,
      signature: PAYER_SIGNATURE,
    });
    expect(signer).toHaveBeenCalledWith(expect.objectContaining({ primaryType: 'CapabilityOffer' }));
  });

  it('refuses a wallet that returns a non-canonical signature', async () => {
    const offer = parseCapabilityOffer(input(), NOW);
    await expect(signCapabilityOffer(offer, DOMAIN, async () => '0x1234')).rejects.toMatchObject({
      code: 'INVALID_SIGNATURE',
    });
  });
});

describe('planBatchPayout', () => {
  const negotiated = {
    capabilities: CAPABILITIES.batch_payout,
    maxBatchSize: 2,
    maxPayoutPerItem: 1_000n,
  };
  const item = (n: number, amount: unknown = '10') => ({ recipient: `0x${n.toString(16).padStart(40, '0')}`, amount });

  it('accepts a batch inside the negotiated limits', () => {
    expect(planBatchPayout(negotiated, [item(1), item(2, 1_000n)])).toEqual([
      { recipient: `0x${'0'.repeat(39)}1`, amount: 10n },
      { recipient: `0x${'0'.repeat(39)}2`, amount: 1_000n },
    ]);
  });

  it.each([
    ['without the batch capability', { ...negotiated, capabilities: CAPABILITIES.milestones }, [item(1)], 'CAPABILITY_NOT_NEGOTIATED'],
    ['above the batch size', negotiated, [item(1), item(2), item(3)], 'BATCH_TOO_LARGE'],
    ['above the per-item limit', negotiated, [item(1, '1001')], 'PAYOUT_ABOVE_LIMIT'],
    ['an empty batch', negotiated, [], 'INVALID_BATCH'],
    ['a zero amount', negotiated, [item(1, 0)], 'INVALID_BATCH'],
    ['a bad recipient', negotiated, [{ recipient: 'bob', amount: '1' }], 'INVALID_BATCH'],
    ['a duplicate recipient', negotiated, [item(1), item(1)], 'INVALID_BATCH'],
    ['a non-list', negotiated, 'all', 'INVALID_BATCH'],
  ])('rejects a batch %s', (_label, caps, items, code) => {
    expect(codeOf(() => planBatchPayout(caps, items))).toBe(code);
  });
});
