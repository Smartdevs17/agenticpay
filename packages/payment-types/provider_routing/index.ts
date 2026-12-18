/**
 * Signed provider routing intents (#1836).
 *
 * An agent that wants a payment routed states, in an intent it signs with its
 * registered Ed25519 key, which providers it allows, the amount and currency,
 * and a short validity window. The router may only pick a provider the intent
 * allows, only for that amount, only once (nonce) and only while the intent is
 * fresh. Without a valid signature there is no routing at all, so a
 * compromised router, proxy or replayed request cannot steer funds to a
 * provider the agent never approved.
 *
 * Signing input: `ROUTING_INTENT_CONTEXT` followed by the canonical JSON of the
 * intent (fixed key order, no whitespace). Both sides use Web Crypto, so this
 * runs unchanged in Node, workers and browsers.
 */

export const ROUTING_INTENT_VERSION = 1;
export const ROUTING_INTENT_CONTEXT = 'agenticpay.provider-routing.v1\n';
export const ROUTING_INTENT_HEADER = 'x-agenticpay-routing-intent';
/** Intents may be valid for at most five minutes. */
export const MAX_ROUTING_INTENT_TTL_SECONDS = 300;
export const ROUTING_INTENT_CLOCK_SKEW_SECONDS = 5;
export const MAX_ALLOWED_PROVIDERS = 8;

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROVIDER = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CURRENCY = /^[A-Z]{3}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,37})$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const KID = /^[A-Za-z0-9._-]{1,64}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/; // 64 bytes, base64url, unpadded

export interface RoutingIntent {
  version: typeof ROUTING_INTENT_VERSION;
  agentId: string;
  tenantId: string;
  paymentId: string;
  /** Integer minor units as a decimal string, so it survives JSON without precision loss. */
  amountMinor: string;
  currency: string;
  /** Providers the agent allows, most preferred first. */
  allowedProviders: string[];
  nonce: string;
  issuedAt: number;
  expiresAt: number;
}

export interface SignedRoutingIntent {
  alg: 'Ed25519';
  kid: string;
  intent: RoutingIntent;
  /** base64url Ed25519 signature over `routingIntentSigningInput(intent)`. */
  signature: string;
}

export type RoutingIntentErrorCode =
  | 'MALFORMED'
  | 'UNKNOWN_KEY'
  | 'AGENT_MISMATCH'
  | 'BAD_SIGNATURE'
  | 'NOT_YET_VALID'
  | 'EXPIRED'
  | 'TOO_LONG_LIVED'
  | 'TENANT_MISMATCH'
  | 'PAYMENT_MISMATCH'
  | 'PROVIDER_NOT_ALLOWED'
  | 'AMOUNT_MISMATCH'
  | 'AMOUNT_EXCEEDS_CAP'
  | 'REPLAYED';

export class RoutingIntentError extends Error {
  readonly code: RoutingIntentErrorCode;

  constructor(code: RoutingIntentErrorCode, message: string) {
    super(message);
    this.name = 'RoutingIntentError';
    this.code = code;
  }
}

function fail(code: RoutingIntentErrorCode, message: string): never {
  throw new RoutingIntentError(code, message);
}

// ---------------------------------------------------------------------------
// Parsing and canonical form
// ---------------------------------------------------------------------------

const INTENT_KEYS = [
  'version',
  'agentId',
  'tenantId',
  'paymentId',
  'amountMinor',
  'currency',
  'allowedProviders',
  'nonce',
  'issuedAt',
  'expiresAt',
] as const;

/** Strictly validate an intent; unknown fields are refused so nothing unsigned rides along. */
export function parseRoutingIntent(input: unknown): RoutingIntent {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) fail('MALFORMED', 'intent must be an object');
  const value = input as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.length !== INTENT_KEYS.length || !INTENT_KEYS.every((key) => key in value)) {
    fail('MALFORMED', `intent must have exactly: ${INTENT_KEYS.join(', ')}`);
  }
  const { version, agentId, tenantId, paymentId, amountMinor, currency, allowedProviders, nonce, issuedAt, expiresAt } = value;
  if (version !== ROUTING_INTENT_VERSION) fail('MALFORMED', 'unsupported intent version');
  for (const [name, id] of [['agentId', agentId], ['tenantId', tenantId], ['paymentId', paymentId]] as const) {
    if (typeof id !== 'string' || !ID.test(id)) fail('MALFORMED', `${name} is invalid`);
  }
  if (typeof amountMinor !== 'string' || !AMOUNT.test(amountMinor) || amountMinor === '0') {
    fail('MALFORMED', 'amountMinor must be a positive integer string');
  }
  if (typeof currency !== 'string' || !CURRENCY.test(currency)) fail('MALFORMED', 'currency must be ISO 4217');
  if (
    !Array.isArray(allowedProviders) ||
    allowedProviders.length === 0 ||
    allowedProviders.length > MAX_ALLOWED_PROVIDERS ||
    !allowedProviders.every((provider) => typeof provider === 'string' && PROVIDER.test(provider)) ||
    new Set(allowedProviders).size !== allowedProviders.length
  ) {
    fail('MALFORMED', `allowedProviders must be 1..${MAX_ALLOWED_PROVIDERS} unique provider slugs`);
  }
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) fail('MALFORMED', 'nonce must be 16..64 base64url characters');
  if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt) || (issuedAt as number) <= 0) {
    fail('MALFORMED', 'issuedAt and expiresAt must be unix seconds');
  }
  return {
    version: ROUTING_INTENT_VERSION,
    agentId: agentId as string,
    tenantId: tenantId as string,
    paymentId: paymentId as string,
    amountMinor,
    currency,
    allowedProviders: [...(allowedProviders as string[])],
    nonce,
    issuedAt: issuedAt as number,
    expiresAt: expiresAt as number,
  };
}

/** Canonical JSON: fixed key order, no whitespace. Signer and verifier must agree byte for byte. */
export function canonicalRoutingIntent(intent: RoutingIntent): string {
  const parsed = parseRoutingIntent(intent);
  return JSON.stringify(parsed, INTENT_KEYS as unknown as string[]);
}

export function routingIntentSigningInput(intent: RoutingIntent): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(ROUTING_INTENT_CONTEXT + canonicalRoutingIntent(intent));
}

export function parseSignedRoutingIntent(input: unknown): SignedRoutingIntent {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) fail('MALFORMED', 'envelope must be an object');
  const { alg, kid, intent, signature, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length > 0) fail('MALFORMED', 'envelope has unknown fields');
  if (alg !== 'Ed25519') fail('MALFORMED', 'alg must be Ed25519');
  if (typeof kid !== 'string' || !KID.test(kid)) fail('MALFORMED', 'kid is invalid');
  if (typeof signature !== 'string' || !SIGNATURE.test(signature)) fail('MALFORMED', 'signature must be 64 bytes base64url');
  return { alg, kid, intent: parseRoutingIntent(intent), signature };
}

/** Header-safe transport: base64url of the envelope JSON. */
export function encodeSignedRoutingIntent(signed: SignedRoutingIntent): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(parseSignedRoutingIntent(signed))));
}

export function decodeSignedRoutingIntent(encoded: unknown): SignedRoutingIntent {
  if (typeof encoded !== 'string' || encoded.length > 8192) fail('MALFORMED', 'encoded intent is missing or too large');
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(base64UrlDecode(encoded)));
  } catch {
    fail('MALFORMED', 'encoded intent is not base64url JSON');
  }
  return parseSignedRoutingIntent(json);
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export interface RoutingAgentKey {
  /** Ed25519 public key registered for the agent. */
  key: CryptoKey;
  /** The agent the key belongs to; a key never signs for another agent. */
  agentId: string;
}

export type RoutingKeyResolver = (kid: string) => Promise<RoutingAgentKey | undefined> | RoutingAgentKey | undefined;

export interface RoutingDecisionContext {
  tenantId: string;
  paymentId: string;
  amountMinor: bigint;
  currency: string;
  /** The provider the router intends to use. */
  provider: string;
}

export interface RoutingIntentMetrics {
  verified: number;
  rejected: Partial<Record<RoutingIntentErrorCode, number>>;
}

export type RoutingIntentEvent =
  | { type: 'routing_intent.verified'; agentId: string; kid: string; paymentId: string; provider: string }
  | { type: 'routing_intent.rejected'; code: RoutingIntentErrorCode; kid?: string; paymentId?: string };

export interface VerifyRoutingIntentOptions {
  resolveKey: RoutingKeyResolver;
  decision: RoutingDecisionContext;
  nowSeconds: number;
  /** Optional per-tenant ceiling, applied on top of the signed amount. */
  amountCapMinor?: bigint;
  /** Atomically record the (agentId, nonce); resolve false if already seen. Keep entries until expiresAt. */
  consumeNonce: (agentId: string, nonce: string, expiresAt: number) => Promise<boolean>;
  metrics?: RoutingIntentMetrics;
  onEvent?: (event: RoutingIntentEvent) => void;
}

export function createRoutingIntentMetrics(): RoutingIntentMetrics {
  return { verified: 0, rejected: {} };
}

export async function verifyRoutingIntent(
  envelope: unknown,
  options: VerifyRoutingIntentOptions,
): Promise<RoutingIntent> {
  let kid: string | undefined;
  try {
    const signed = parseSignedRoutingIntent(envelope);
    kid = signed.kid;
    const { intent } = signed;

    const registered = await options.resolveKey(signed.kid);
    if (!registered) fail('UNKNOWN_KEY', `no routing key registered for kid ${signed.kid}`);
    if (registered.agentId !== intent.agentId) fail('AGENT_MISMATCH', 'key is registered to a different agent');

    const valid = await crypto.subtle.verify(
      { name: 'Ed25519' },
      registered.key,
      base64UrlDecode(signed.signature),
      routingIntentSigningInput(intent),
    );
    if (!valid) fail('BAD_SIGNATURE', 'routing intent signature does not verify');

    if (intent.expiresAt <= intent.issuedAt || intent.expiresAt - intent.issuedAt > MAX_ROUTING_INTENT_TTL_SECONDS) {
      fail('TOO_LONG_LIVED', `intent lifetime must be 1..${MAX_ROUTING_INTENT_TTL_SECONDS}s`);
    }
    if (intent.issuedAt > options.nowSeconds + ROUTING_INTENT_CLOCK_SKEW_SECONDS) fail('NOT_YET_VALID', 'intent issued in the future');
    if (intent.expiresAt <= options.nowSeconds) fail('EXPIRED', 'intent has expired');

    const { decision } = options;
    if (intent.tenantId !== decision.tenantId) fail('TENANT_MISMATCH', 'intent was signed for another tenant');
    if (intent.paymentId !== decision.paymentId) fail('PAYMENT_MISMATCH', 'intent was signed for another payment');
    if (!intent.allowedProviders.includes(decision.provider)) {
      fail('PROVIDER_NOT_ALLOWED', `provider ${decision.provider} is not in the signed allow-list`);
    }
    if (BigInt(intent.amountMinor) !== decision.amountMinor || intent.currency !== decision.currency) {
      fail('AMOUNT_MISMATCH', 'routed amount or currency differs from the signed intent');
    }
    if (options.amountCapMinor !== undefined && decision.amountMinor > options.amountCapMinor) {
      fail('AMOUNT_EXCEEDS_CAP', 'amount exceeds the tenant routing cap');
    }
    // Nonce last, so an intent refused for another reason can still be corrected and resent.
    if (!(await options.consumeNonce(intent.agentId, intent.nonce, intent.expiresAt))) {
      fail('REPLAYED', 'routing intent nonce was already used');
    }

    if (options.metrics) options.metrics.verified += 1;
    options.onEvent?.({
      type: 'routing_intent.verified',
      agentId: intent.agentId,
      kid: signed.kid,
      paymentId: intent.paymentId,
      provider: decision.provider,
    });
    return intent;
  } catch (error) {
    if (error instanceof RoutingIntentError) {
      if (options.metrics) options.metrics.rejected[error.code] = (options.metrics.rejected[error.code] ?? 0) + 1;
      options.onEvent?.({ type: 'routing_intent.rejected', code: error.code, kid, paymentId: options.decision?.paymentId });
    }
    throw error;
  }
}

/** Import a base64 SPKI (or raw 32-byte) Ed25519 public key for `RoutingAgentKey.key`. */
export async function importRoutingPublicKey(encoded: string): Promise<CryptoKey> {
  const bytes = base64Decode(encoded);
  const format = bytes.byteLength === 32 ? 'raw' : 'spki';
  return crypto.subtle.importKey(format, bytes, { name: 'Ed25519' }, false, ['verify']);
}

// ---------------------------------------------------------------------------
// Encoding helpers (shared with the agent SDK signer)
// ---------------------------------------------------------------------------

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new RoutingIntentError('MALFORMED', 'value is not base64url');
  return base64Decode(value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '='));
}

function base64Decode(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
