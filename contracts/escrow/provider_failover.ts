/**
 * Escrow-side gate for provider failover (#1837).
 *
 * `ProviderFailover.sol` executes a failover only with an EIP-712
 * FailoverIntent signed by its `authorizedSigner`. This module is what the
 * signer runs before it signs: it accepts only a short-lived, scoped token
 * minted by the edge worker (`workers/src/handlers/provider_failover`), checks
 * that the token is bound to exactly the failover being asked for, spends its
 * `jti` once, and caps the intent deadline at the token's own expiry so the
 * on-chain authority is no longer-lived than the token that granted it.
 *
 * Dependency free (Web Crypto + the keccak256 already used by batch payout),
 * so it runs in Node, workers and the browser alike.
 */
import { keccak256, toHex, type Hex } from '../batch_payout/capability_negotiation';

export const FAILOVER_TOKEN_ISSUER = 'agenticpay-failover-worker';
export const FAILOVER_TOKEN_AUDIENCE = 'agenticpay-escrow-signer';
export const FAILOVER_TOKEN_SCOPE = 'provider:failover:execute';
export const FAILOVER_TOKEN_TYPE = 'failover+jwt';
/** Tokens may live at most this long; anything longer is refused even if signed. */
export const MAX_FAILOVER_TOKEN_TTL_SECONDS = 120;
/** Mirrors ProviderFailover.MAX_INTENT_LIFETIME. */
export const MAX_INTENT_LIFETIME_SECONDS = 60 * 60;
/** Tolerated clock skew between the worker and the signer. */
export const CLOCK_SKEW_SECONDS = 5;

export const DOMAIN_NAME = 'AgenticPayProviderFailover';
export const DOMAIN_VERSION = '1';
export const INTENT_TYPE =
  'FailoverIntent(bytes32 paymentId,bytes32 fromProvider,bytes32 toProvider,uint256 nonce,uint256 deadline,address executor)';
const DOMAIN_TYPE = 'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)';

const BYTES32 = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const ZERO_BYTES32 = `0x${'0'.repeat(64)}`;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const JTI = /^[A-Za-z0-9-]{8,64}$/;

export type FailoverTokenErrorCode =
  | 'TOKEN_MALFORMED'
  | 'TOKEN_UNKNOWN_KEY'
  | 'TOKEN_BAD_SIGNATURE'
  | 'TOKEN_WRONG_AUDIENCE'
  | 'TOKEN_WRONG_SCOPE'
  | 'TOKEN_NOT_YET_VALID'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_TOO_LONG_LIVED'
  | 'TOKEN_BINDING_MISMATCH'
  | 'TOKEN_REPLAYED'
  | 'INTENT_INVALID';

export class FailoverTokenError extends Error {
  readonly code: FailoverTokenErrorCode;

  constructor(code: FailoverTokenErrorCode, message: string) {
    super(message);
    this.name = 'FailoverTokenError';
    this.code = code;
  }
}

function fail(code: FailoverTokenErrorCode, message: string): never {
  throw new FailoverTokenError(code, message);
}

export interface FailoverBinding {
  paymentId: string;
  fromProvider: string;
  toProvider: string;
  executor: string;
}

export interface FailoverTokenClaims extends FailoverBinding {
  iss: string;
  aud: string;
  scope: string;
  sub: string;
  iat: number;
  exp: number;
  jti: string;
}

export interface FailoverIntent {
  paymentId: Hex;
  fromProvider: Hex;
  toProvider: Hex;
  nonce: bigint;
  deadline: bigint;
  executor: Hex;
}

export interface FailoverDomain {
  chainId: number | bigint;
  verifyingContract: string;
}

/** Ed25519 public keys by `kid`: keep the old key here while a rotation drains. */
export type FailoverKeyRing = ReadonlyMap<string, CryptoKey>;

/** Import base64 SPKI (or raw 32-byte) Ed25519 public keys into a key ring. */
export async function importFailoverPublicKeys(keys: Record<string, string>): Promise<FailoverKeyRing> {
  const ring = new Map<string, CryptoKey>();
  for (const [kid, encoded] of Object.entries(keys)) {
    const bytes = decodeBase64(encoded);
    const format = bytes.byteLength === 32 ? 'raw' : 'spki';
    ring.set(kid, await crypto.subtle.importKey(format, bytes, { name: 'Ed25519' }, false, ['verify']));
  }
  return ring;
}

// ---------------------------------------------------------------------------
// Token verification
// ---------------------------------------------------------------------------

export interface VerifyFailoverTokenOptions {
  keys: FailoverKeyRing;
  /** The failover the caller is asking the signer to authorise. */
  expected: FailoverBinding;
  nowSeconds: number;
  /**
   * Atomically record the jti; resolve false if it was already spent. Back it
   * with a store that outlives the token (TTL >= exp - now).
   */
  consumeJti: (jti: string, expiresAt: number) => Promise<boolean>;
}

export async function verifyFailoverToken(
  token: unknown,
  options: VerifyFailoverTokenOptions,
): Promise<FailoverTokenClaims> {
  if (typeof token !== 'string' || token.length > 4096) fail('TOKEN_MALFORMED', 'token must be a compact string');
  const parts = token.split('.');
  if (parts.length !== 3) fail('TOKEN_MALFORMED', 'token must have three segments');
  const [headerPart, claimsPart, signaturePart] = parts;

  const header = decodeJsonSegment(headerPart);
  if (header.alg !== 'EdDSA' || header.typ !== FAILOVER_TOKEN_TYPE || typeof header.kid !== 'string') {
    fail('TOKEN_MALFORMED', 'unexpected token header');
  }
  const key = options.keys.get(header.kid);
  if (!key) fail('TOKEN_UNKNOWN_KEY', `no verification key for kid ${header.kid}`);

  let signature: ArrayBuffer;
  try {
    signature = decodeBase64Url(signaturePart);
  } catch {
    fail('TOKEN_MALFORMED', 'signature is not base64url');
  }
  const valid = await crypto.subtle.verify(
    { name: 'Ed25519' },
    key,
    signature,
    new TextEncoder().encode(`${headerPart}.${claimsPart}`),
  );
  if (!valid) fail('TOKEN_BAD_SIGNATURE', 'token signature does not verify');

  // Only parse claims once the signature holds.
  const claims = parseClaims(decodeJsonSegment(claimsPart));
  if (claims.iss !== FAILOVER_TOKEN_ISSUER || claims.aud !== FAILOVER_TOKEN_AUDIENCE) {
    fail('TOKEN_WRONG_AUDIENCE', 'token was not issued for the escrow signer');
  }
  if (claims.scope !== FAILOVER_TOKEN_SCOPE) fail('TOKEN_WRONG_SCOPE', 'token scope does not allow failover');
  if (claims.exp - claims.iat > MAX_FAILOVER_TOKEN_TTL_SECONDS || claims.exp <= claims.iat) {
    fail('TOKEN_TOO_LONG_LIVED', `token lifetime must be 1..${MAX_FAILOVER_TOKEN_TTL_SECONDS}s`);
  }
  if (claims.iat > options.nowSeconds + CLOCK_SKEW_SECONDS) fail('TOKEN_NOT_YET_VALID', 'token issued in the future');
  if (claims.exp <= options.nowSeconds) fail('TOKEN_EXPIRED', 'token has expired');

  const expected = normaliseBinding(options.expected);
  for (const field of ['paymentId', 'fromProvider', 'toProvider', 'executor'] as const) {
    if (claims[field] !== expected[field]) fail('TOKEN_BINDING_MISMATCH', `token is not bound to this ${field}`);
  }
  // Spend last, so a token rejected for another reason is not burnt.
  if (!(await options.consumeJti(claims.jti, claims.exp))) fail('TOKEN_REPLAYED', 'token has already been used');
  return claims;
}

function parseClaims(value: Record<string, unknown>): FailoverTokenClaims {
  const { iss, aud, scope, sub, iat, exp, jti } = value;
  if (
    typeof iss !== 'string' || typeof aud !== 'string' || typeof scope !== 'string' ||
    typeof sub !== 'string' || sub.length === 0 || sub.length > 256 ||
    !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) ||
    typeof jti !== 'string' || !JTI.test(jti)
  ) {
    fail('TOKEN_MALFORMED', 'token claims are incomplete');
  }
  let binding: FailoverBinding;
  try {
    binding = normaliseBinding(value as unknown as FailoverBinding);
  } catch {
    fail('TOKEN_MALFORMED', 'token binding is invalid');
  }
  return { iss, aud, scope, sub, iat: iat as number, exp: exp as number, jti, ...binding };
}

function normaliseBinding(binding: FailoverBinding): FailoverBinding {
  const lower = (value: unknown) => (typeof value === 'string' ? value.toLowerCase() : '');
  const out = {
    paymentId: lower(binding?.paymentId),
    fromProvider: lower(binding?.fromProvider),
    toProvider: lower(binding?.toProvider),
    executor: lower(binding?.executor),
  };
  if (
    !BYTES32.test(out.paymentId) || out.paymentId === ZERO_BYTES32 ||
    !BYTES32.test(out.fromProvider) || out.fromProvider === ZERO_BYTES32 ||
    !BYTES32.test(out.toProvider) || out.toProvider === ZERO_BYTES32 ||
    out.fromProvider === out.toProvider ||
    !ADDRESS.test(out.executor) || out.executor === ZERO_ADDRESS
  ) {
    fail('INTENT_INVALID', 'failover binding is invalid');
  }
  return out;
}

// ---------------------------------------------------------------------------
// Authorisation: token -> EIP-712 intent the contract accepts
// ---------------------------------------------------------------------------

export type FailoverTypedDataSigner = (typedData: ReturnType<typeof failoverIntentTypedData>) => Promise<string>;

export interface FailoverMetrics {
  authorised: number;
  denied: Partial<Record<FailoverTokenErrorCode, number>>;
}

export type FailoverAuditEvent =
  | { type: 'provider_failover.authorised'; jti: string; sub: string; paymentId: string; nonce: string; deadline: string }
  | { type: 'provider_failover.denied'; code: FailoverTokenErrorCode; paymentId: string };

export interface AuthorizeFailoverOptions extends Omit<VerifyFailoverTokenOptions, 'expected'> {
  request: FailoverBinding;
  /** The contract's current `nextNonce`. */
  nonce: bigint;
  domain: FailoverDomain;
  sign: FailoverTypedDataSigner;
  metrics?: FailoverMetrics;
  onEvent?: (event: FailoverAuditEvent) => void;
}

export function createFailoverMetrics(): FailoverMetrics {
  return { authorised: 0, denied: {} };
}

export async function authorizeProviderFailover(
  token: unknown,
  options: AuthorizeFailoverOptions,
): Promise<{ intent: FailoverIntent; digest: Hex; signature: Hex; claims: FailoverTokenClaims }> {
  try {
    if (typeof options.nonce !== 'bigint' || options.nonce < 0n) fail('INTENT_INVALID', 'nonce must be a uint256');
    const claims = await verifyFailoverToken(token, { ...options, expected: options.request });
    // The intent dies with the token, and never outlives the contract's own cap.
    const deadline = BigInt(Math.min(claims.exp, options.nowSeconds + MAX_INTENT_LIFETIME_SECONDS));
    const intent: FailoverIntent = {
      paymentId: claims.paymentId as Hex,
      fromProvider: claims.fromProvider as Hex,
      toProvider: claims.toProvider as Hex,
      nonce: options.nonce,
      deadline,
      executor: claims.executor as Hex,
    };
    const digest = failoverIntentDigest(intent, options.domain);
    const signature = parseSignature(await options.sign(failoverIntentTypedData(intent, options.domain)));
    if (options.metrics) options.metrics.authorised += 1;
    options.onEvent?.({
      type: 'provider_failover.authorised',
      jti: claims.jti,
      sub: claims.sub,
      paymentId: claims.paymentId,
      nonce: intent.nonce.toString(),
      deadline: intent.deadline.toString(),
    });
    return { intent, digest, signature, claims };
  } catch (error) {
    if (error instanceof FailoverTokenError) {
      if (options.metrics) options.metrics.denied[error.code] = (options.metrics.denied[error.code] ?? 0) + 1;
      options.onEvent?.({
        type: 'provider_failover.denied',
        code: error.code,
        paymentId: typeof options.request?.paymentId === 'string' ? options.request.paymentId.toLowerCase() : '',
      });
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// EIP-712, byte for byte what ProviderFailover.sol hashes
// ---------------------------------------------------------------------------

export function failoverIntentTypedData(intent: FailoverIntent, domain: FailoverDomain) {
  return {
    domain: {
      name: DOMAIN_NAME,
      version: DOMAIN_VERSION,
      chainId: BigInt(domain.chainId),
      verifyingContract: domain.verifyingContract.toLowerCase() as Hex,
    },
    types: {
      FailoverIntent: [
        { name: 'paymentId', type: 'bytes32' },
        { name: 'fromProvider', type: 'bytes32' },
        { name: 'toProvider', type: 'bytes32' },
        { name: 'nonce', type: 'uint256' },
        { name: 'deadline', type: 'uint256' },
        { name: 'executor', type: 'address' },
      ],
    },
    primaryType: 'FailoverIntent' as const,
    message: { ...intent },
  };
}

export function failoverIntentDigest(intent: FailoverIntent, domain: FailoverDomain): Hex {
  const verifyingContract = domain.verifyingContract.toLowerCase();
  if (!ADDRESS.test(verifyingContract)) fail('INTENT_INVALID', 'verifyingContract must be an address');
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
      keccak256(utf8(INTENT_TYPE)),
      word(BigInt(intent.paymentId)),
      word(BigInt(intent.fromProvider)),
      word(BigInt(intent.toProvider)),
      word(intent.nonce),
      word(intent.deadline),
      word(BigInt(intent.executor)),
    ),
  );
  return toHex(keccak256(concat(new Uint8Array([0x19, 0x01]), domainSeparator, structHash)));
}

const SECP256K1_HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/** The contract rejects high-s and v other than 27/28; refuse them before broadcasting. */
function parseSignature(signature: unknown): Hex {
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    fail('INTENT_INVALID', 'signer returned a malformed signature');
  }
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = Number.parseInt(signature.slice(130, 132), 16);
  if (r === 0n || s === 0n || s > SECP256K1_HALF_ORDER || (v !== 27 && v !== 28)) {
    fail('INTENT_INVALID', 'signer returned a non-canonical signature');
  }
  return signature.toLowerCase() as Hex;
}

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function word(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 256n) fail('INTENT_INVALID', 'value does not fit in 32 bytes');
  const out = new Uint8Array(32);
  let remaining = value;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function decodeBase64(value: string): ArrayBuffer {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out.buffer;
}

function decodeBase64Url(value: string): ArrayBuffer {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new Error('not base64url');
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  return decodeBase64(padded);
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(decodeBase64Url(segment)));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    fail('TOKEN_MALFORMED', 'token segment is not base64url JSON');
  }
}
