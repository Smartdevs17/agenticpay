/**
 * Batch payout side of the signed escrow capability negotiation (#1832).
 *
 * The on-chain `CapabilityNegotiation` contract
 * (`contracts/escrow/capability_negotiation`) only accepts a capability offer
 * that both the payer and the payee signed as EIP-712 typed data. This module
 * is the off-chain half:
 *
 *   - `parseCapabilityOffer` validates untrusted input with exactly the rules
 *     the contract enforces, so a bad offer is refused before anyone is asked
 *     to sign it (and never burns a wallet prompt or gas);
 *   - `capabilityOfferTypedData` / `capabilityOfferDigest` produce the typed
 *     data a wallet signs and the digest the contract verifies (a test pins
 *     the digest against the Solidity implementation);
 *   - `signCapabilityOffer` collects one party's signature through an
 *     injected wallet signer and rejects non-canonical signatures, which the
 *     contract would also reject;
 *   - `planBatchPayout` refuses a batch that exceeds what was negotiated.
 *
 * No dependencies: keccak-256 is implemented here so the module runs in any
 * JavaScript runtime the batch payout tooling uses.
 */

export const CAPABILITIES = {
  partial_release: 1 << 0,
  milestones: 1 << 1,
  batch_payout: 1 << 2,
  auto_refund: 1 << 3,
  arbitration: 1 << 4,
} as const;

export type CapabilityName = keyof typeof CAPABILITIES;

export const SUPPORTED_CAPABILITIES = Object.values(CAPABILITIES).reduce((mask, bit) => mask | bit, 0);
export const MAX_BATCH_SIZE = 500;
export const MAX_OFFER_LIFETIME_SECONDS = 24 * 60 * 60;
const UINT256_MAX = (1n << 256n) - 1n;
const SECP256K1_HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export type Hex = `0x${string}`;

export interface CapabilityOffer {
  escrowId: Hex;
  payer: Hex;
  payee: Hex;
  /** Bitmask of `CAPABILITIES`. */
  capabilities: number;
  maxBatchSize: number;
  maxPayoutPerItem: bigint;
  nonce: bigint;
  /** Unix seconds. */
  deadline: bigint;
}

export interface NegotiationDomain {
  chainId: bigint | number;
  verifyingContract: string;
}

export type CapabilityNegotiationErrorCode =
  | 'INVALID_OFFER'
  | 'UNSUPPORTED_CAPABILITY'
  | 'INVALID_BATCH_SIZE'
  | 'OFFER_EXPIRED'
  | 'OFFER_TOO_LONG_LIVED'
  | 'INVALID_SIGNATURE'
  | 'CAPABILITY_NOT_NEGOTIATED'
  | 'BATCH_TOO_LARGE'
  | 'PAYOUT_ABOVE_LIMIT'
  | 'INVALID_BATCH';

export class CapabilityNegotiationError extends Error {
  readonly code: CapabilityNegotiationErrorCode;

  constructor(code: CapabilityNegotiationErrorCode, message: string) {
    super(message);
    this.name = 'CapabilityNegotiationError';
    this.code = code;
  }
}

const fail = (code: CapabilityNegotiationErrorCode, message: string): never => {
  throw new CapabilityNegotiationError(code, message);
};

// ---------------------------------------------------------------------------
// Input parsing (mirrors CapabilityNegotiation._validate)
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseHex(value: unknown, bytes: number, field: string): Hex {
  if (typeof value !== 'string' || !new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(value)) {
    fail('INVALID_OFFER', `${field} must be a ${bytes}-byte hex string`);
  }
  const hex = (value as string).toLowerCase() as Hex;
  if (/^0x0+$/.test(hex)) fail('INVALID_OFFER', `${field} must not be zero`);
  return hex;
}

/** Accepts bigint, a safe integer, or a decimal string; never floats or hex strings. */
function parseUint(value: unknown, field: string, max: bigint = UINT256_MAX): bigint {
  let parsed: bigint | undefined;
  if (typeof value === 'bigint') parsed = value;
  else if (typeof value === 'number' && Number.isSafeInteger(value)) parsed = BigInt(value);
  else if (typeof value === 'string' && /^(0|[1-9][0-9]{0,77})$/.test(value)) parsed = BigInt(value);
  if (parsed === undefined || parsed < 0n || parsed > max) {
    return fail('INVALID_OFFER', `${field} must be an unsigned integer no larger than ${max}`);
  }
  return parsed;
}

function parseCapabilities(value: unknown): number {
  if (!Array.isArray(value) || value.length === 0 || value.length > Object.keys(CAPABILITIES).length) {
    return fail('INVALID_OFFER', 'capabilities must be a non-empty list of capability names');
  }
  let mask = 0;
  for (const name of value) {
    if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(CAPABILITIES, name)) {
      return fail('UNSUPPORTED_CAPABILITY', `unsupported capability: ${String(name).slice(0, 32)}`);
    }
    const bit = CAPABILITIES[name as CapabilityName];
    if (mask & bit) fail('INVALID_OFFER', `duplicate capability: ${name}`);
    mask |= bit;
  }
  return mask;
}

const OFFER_KEYS = new Set([
  'escrowId',
  'payer',
  'payee',
  'capabilities',
  'maxBatchSize',
  'maxPayoutPerItem',
  'nonce',
  'deadline',
]);

/**
 * Validate an untrusted offer. `nowSeconds` is the current chain time; offers
 * must expire after it and no more than a day ahead, like on-chain.
 */
export function parseCapabilityOffer(input: unknown, nowSeconds: number): CapabilityOffer {
  if (!isPlainObject(input)) return fail('INVALID_OFFER', 'offer must be an object');
  for (const key of Object.keys(input)) {
    if (!OFFER_KEYS.has(key)) fail('INVALID_OFFER', `unexpected field: ${key.slice(0, 32)}`);
  }

  const escrowId = parseHex(input.escrowId, 32, 'escrowId');
  const payer = parseHex(input.payer, 20, 'payer');
  const payee = parseHex(input.payee, 20, 'payee');
  if (payer === payee) fail('INVALID_OFFER', 'payer and payee must differ');

  const capabilities = parseCapabilities(input.capabilities);
  const maxBatchSize = Number(parseUint(input.maxBatchSize, 'maxBatchSize', 0xffffn));
  const batch = (capabilities & CAPABILITIES.batch_payout) !== 0;
  if (batch ? maxBatchSize === 0 || maxBatchSize > MAX_BATCH_SIZE : maxBatchSize !== 0) {
    fail('INVALID_BATCH_SIZE', batch ? `maxBatchSize must be 1-${MAX_BATCH_SIZE}` : 'maxBatchSize requires batch_payout');
  }

  const maxPayoutPerItem = parseUint(input.maxPayoutPerItem, 'maxPayoutPerItem');
  if (maxPayoutPerItem === 0n) fail('INVALID_OFFER', 'maxPayoutPerItem must be positive');
  const nonce = parseUint(input.nonce, 'nonce');
  const deadline = parseUint(input.deadline, 'deadline');
  const now = BigInt(Math.floor(nowSeconds));
  if (deadline <= now) fail('OFFER_EXPIRED', 'offer deadline has passed');
  if (deadline > now + BigInt(MAX_OFFER_LIFETIME_SECONDS)) fail('OFFER_TOO_LONG_LIVED', 'offer may live at most one day');

  return { escrowId, payer, payee, capabilities, maxBatchSize, maxPayoutPerItem, nonce, deadline };
}

export function capabilityNames(mask: number): CapabilityName[] {
  return (Object.keys(CAPABILITIES) as CapabilityName[]).filter((name) => (mask & CAPABILITIES[name]) !== 0);
}

// ---------------------------------------------------------------------------
// EIP-712
// ---------------------------------------------------------------------------

export const DOMAIN_NAME = 'AgenticPayCapabilityNegotiation';
export const DOMAIN_VERSION = '1';
export const OFFER_TYPE =
  'CapabilityOffer(bytes32 escrowId,address payer,address payee,uint32 capabilities,uint16 maxBatchSize,uint256 maxPayoutPerItem,uint256 nonce,uint256 deadline)';
const DOMAIN_TYPE = 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)';

/** Typed data in the shape viem's `signTypedData` and ethers' `signTypedData` accept. */
export function capabilityOfferTypedData(offer: CapabilityOffer, domain: NegotiationDomain) {
  return {
    domain: {
      name: DOMAIN_NAME,
      version: DOMAIN_VERSION,
      chainId: BigInt(domain.chainId),
      verifyingContract: parseHex(domain.verifyingContract, 20, 'verifyingContract'),
    },
    types: {
      CapabilityOffer: [
        { name: 'escrowId', type: 'bytes32' },
        { name: 'payer', type: 'address' },
        { name: 'payee', type: 'address' },
        { name: 'capabilities', type: 'uint32' },
        { name: 'maxBatchSize', type: 'uint16' },
        { name: 'maxPayoutPerItem', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
      ],
    },
    primaryType: 'CapabilityOffer' as const,
    message: { ...offer },
  };
}

/** The digest the contract recovers both signatures from. */
export function capabilityOfferDigest(offer: CapabilityOffer, domain: NegotiationDomain): Hex {
  const verifyingContract = parseHex(domain.verifyingContract, 20, 'verifyingContract');
  const domainSeparator = keccak256(
    concat(
      keccak256(utf8(DOMAIN_TYPE)),
      keccak256(utf8(DOMAIN_NAME)),
      keccak256(utf8(DOMAIN_VERSION)),
      word(BigInt(domain.chainId)),
      word(BigInt(verifyingContract)),
    ),
  );
  const structHash = keccak256(
    concat(
      keccak256(utf8(OFFER_TYPE)),
      hexBytes(offer.escrowId),
      word(BigInt(offer.payer)),
      word(BigInt(offer.payee)),
      word(BigInt(offer.capabilities)),
      word(BigInt(offer.maxBatchSize)),
      word(offer.maxPayoutPerItem),
      word(offer.nonce),
      word(offer.deadline),
    ),
  );
  return toHex(keccak256(concat(new Uint8Array([0x19, 0x01]), domainSeparator, structHash)));
}

// ---------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------

export interface CanonicalSignature {
  r: bigint;
  s: bigint;
  v: 27 | 28;
  hex: Hex;
}

/** Accept only signatures the contract accepts: 65 bytes, r != 0, low non-zero s, v 27/28. */
export function parseSignature(signature: unknown): CanonicalSignature {
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    return fail('INVALID_SIGNATURE', 'signature must be 65 bytes of hex');
  }
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = Number.parseInt(signature.slice(130, 132), 16);
  if (r === 0n || s === 0n || s > SECP256K1_HALF_ORDER) {
    fail('INVALID_SIGNATURE', 'signature is not canonical (high or zero s/r)');
  }
  if (v !== 27 && v !== 28) fail('INVALID_SIGNATURE', 'signature v must be 27 or 28');
  return { r, s, v: v as 27 | 28, hex: signature.toLowerCase() as Hex };
}

export type TypedDataSigner = (typedData: ReturnType<typeof capabilityOfferTypedData>) => Promise<string>;

/** Collect one party's signature through its wallet and check it is canonical. */
export async function signCapabilityOffer(
  offer: CapabilityOffer,
  domain: NegotiationDomain,
  signer: TypedDataSigner,
): Promise<{ digest: Hex; signature: Hex }> {
  const typedData = capabilityOfferTypedData(offer, domain);
  const digest = capabilityOfferDigest(offer, domain);
  const signature = parseSignature(await signer(typedData));
  return { digest, signature: signature.hex };
}

// ---------------------------------------------------------------------------
// Batch payout enforcement
// ---------------------------------------------------------------------------

export interface NegotiatedCapabilities {
  capabilities: number;
  maxBatchSize: number;
  maxPayoutPerItem: bigint;
}

export interface PayoutItem {
  recipient: Hex;
  amount: bigint;
}

/** Validate a batch against the negotiated limits; returns the normalised items. */
export function planBatchPayout(negotiated: NegotiatedCapabilities, items: unknown): PayoutItem[] {
  if ((negotiated.capabilities & CAPABILITIES.batch_payout) === 0) {
    fail('CAPABILITY_NOT_NEGOTIATED', 'batch_payout was not negotiated for this escrow');
  }
  if (!Array.isArray(items) || items.length === 0) return fail('INVALID_BATCH', 'batch must be a non-empty list');
  if (items.length > negotiated.maxBatchSize) {
    fail('BATCH_TOO_LARGE', `batch of ${items.length} exceeds the negotiated ${negotiated.maxBatchSize}`);
  }
  const seen = new Set<string>();
  return items.map((item, index) => {
    if (!isPlainObject(item)) return fail('INVALID_BATCH', `item ${index} must be an object`);
    let recipient: Hex;
    let amount: bigint;
    try {
      recipient = parseHex(item.recipient, 20, 'recipient');
      amount = parseUint(item.amount, 'amount');
    } catch (error) {
      return fail('INVALID_BATCH', `item ${index}: ${(error as Error).message}`);
    }
    if (amount === 0n) fail('INVALID_BATCH', `item ${index}: amount must be positive`);
    if (amount > negotiated.maxPayoutPerItem) {
      fail('PAYOUT_ABOVE_LIMIT', `item ${index}: amount exceeds the negotiated per-item limit`);
    }
    if (seen.has(recipient)) fail('INVALID_BATCH', `item ${index}: duplicate recipient`);
    seen.add(recipient);
    return { recipient, amount };
  });
}

// ---------------------------------------------------------------------------
// Byte helpers and keccak-256
// ---------------------------------------------------------------------------

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function hexBytes(hex: string): Uint8Array {
  const clean = hex.slice(2);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function word(value: bigint): Uint8Array {
  return hexBytes(`0x${value.toString(16).padStart(64, '0')}`);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function toHex(bytes: Uint8Array): Hex {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

const MASK_64 = (1n << 64n) - 1n;
const ROUND_CONSTANTS = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
/** Rotation offsets indexed [x][y]. */
const ROTATIONS = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
];

const rotl = (lane: bigint, n: number): bigint =>
  n === 0 ? lane : ((lane << BigInt(n)) | (lane >> BigInt(64 - n))) & MASK_64;

function keccakF1600(state: bigint[]): void {
  const c = new Array<bigint>(5);
  const b = new Array<bigint>(25);
  for (const rc of ROUND_CONSTANTS) {
    for (let x = 0; x < 5; x++) c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) state[x + y] ^= d;
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(state[x + 5 * y], ROTATIONS[x][y]);
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 25; y += 5) state[x + y] = b[x + y] ^ (~b[((x + 1) % 5) + y] & MASK_64 & b[((x + 2) % 5) + y]);
    }
    state[0] ^= rc;
  }
}

/** Keccak-256 (the Ethereum variant, padding 0x01), not NIST SHA3-256. */
export function keccak256(data: Uint8Array): Uint8Array {
  const rate = 136;
  const padded = new Uint8Array(Math.ceil((data.length + 1) / rate) * rate);
  padded.set(data);
  padded[data.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;

  const state = new Array<bigint>(25).fill(0n);
  for (let offset = 0; offset < padded.length; offset += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let j = 7; j >= 0; j--) lane = (lane << 8n) | BigInt(padded[offset + i * 8 + j]);
      state[i] ^= lane;
    }
    keccakF1600(state);
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) {
    let lane = state[i];
    for (let j = 0; j < 8; j++) {
      out[i * 8 + j] = Number(lane & 0xffn);
      lane >>= 8n;
    }
  }
  return out;
}
