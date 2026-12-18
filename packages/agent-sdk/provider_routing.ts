/**
 * Agent-side signer for provider routing intents (#1836).
 *
 * An agent registers the public half of an Ed25519 key with AgenticPay once,
 * then signs a fresh intent for each payment it wants routed. The router only
 * routes to providers the agent listed, for the exact amount, once and while
 * the intent is fresh; see `packages/payment-types/provider_routing`.
 *
 *   const { privateKey, publicKeySpki } = await generateRoutingKeyPair();
 *   // register publicKeySpki for kid 'agent-7-2026-12'
 *   const intent = createRoutingIntent({ agentId, tenantId, paymentId, amountMinor: 2500n,
 *     currency: 'USD', allowedProviders: ['stripe', 'adyen'] });
 *   const signed = await signRoutingIntent(intent, { privateKey, kid: 'agent-7-2026-12' });
 *   headers[ROUTING_INTENT_HEADER] = encodeSignedRoutingIntent(signed);
 */
import {
  MAX_ROUTING_INTENT_TTL_SECONDS,
  ROUTING_INTENT_HEADER,
  ROUTING_INTENT_VERSION,
  base64UrlEncode,
  encodeSignedRoutingIntent,
  parseRoutingIntent,
  routingIntentSigningInput,
  type RoutingIntent,
  type SignedRoutingIntent,
} from '../payment-types/provider_routing/index';

export { ROUTING_INTENT_HEADER, encodeSignedRoutingIntent };
export type { RoutingIntent, SignedRoutingIntent };

export const DEFAULT_ROUTING_INTENT_TTL_SECONDS = 60;

export interface CreateRoutingIntentInput {
  agentId: string;
  tenantId: string;
  paymentId: string;
  amountMinor: bigint | number | string;
  currency: string;
  allowedProviders: string[];
  ttlSeconds?: number;
  /** Unix seconds; defaults to now. */
  issuedAt?: number;
  /** Defaults to 128 random bits. */
  nonce?: string;
}

export function createRoutingIntent(input: CreateRoutingIntentInput): RoutingIntent {
  const ttl = input.ttlSeconds ?? DEFAULT_ROUTING_INTENT_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_ROUTING_INTENT_TTL_SECONDS) {
    throw new RangeError(`ttlSeconds must be between 1 and ${MAX_ROUTING_INTENT_TTL_SECONDS}`);
  }
  if (typeof input.amountMinor === 'number' && !Number.isSafeInteger(input.amountMinor)) {
    throw new RangeError('amountMinor must be a safe integer; pass a bigint or string for large amounts');
  }
  const issuedAt = input.issuedAt ?? Math.floor(Date.now() / 1000);
  // parseRoutingIntent applies the same validation the verifier will, so a bad
  // intent fails here rather than at the router.
  return parseRoutingIntent({
    version: ROUTING_INTENT_VERSION,
    agentId: input.agentId,
    tenantId: input.tenantId,
    paymentId: input.paymentId,
    amountMinor: BigInt(input.amountMinor).toString(),
    currency: input.currency,
    allowedProviders: input.allowedProviders,
    nonce: input.nonce ?? base64UrlEncode(crypto.getRandomValues(new Uint8Array(16))),
    issuedAt,
    expiresAt: issuedAt + ttl,
  });
}

export interface RoutingSigningKey {
  /** Ed25519 private key, or its base64 PKCS#8 encoding. */
  privateKey: CryptoKey | string;
  kid: string;
}

export async function signRoutingIntent(intent: RoutingIntent, key: RoutingSigningKey): Promise<SignedRoutingIntent> {
  const privateKey = typeof key.privateKey === 'string' ? await importPrivateKey(key.privateKey) : key.privateKey;
  const signature = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, routingIntentSigningInput(intent));
  return {
    alg: 'Ed25519',
    kid: key.kid,
    intent: parseRoutingIntent(intent),
    signature: base64UrlEncode(new Uint8Array(signature)),
  };
}

/** Generate a key pair; register `publicKeySpki` (base64) and keep `privateKey` in the agent's secret store. */
export async function generateRoutingKeyPair(): Promise<{ privateKey: CryptoKey; publicKeySpki: string }> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  let binary = '';
  for (const byte of spki) binary += String.fromCharCode(byte);
  return { privateKey: pair.privateKey, publicKeySpki: btoa(binary) };
}

function importPrivateKey(pkcs8Base64: string): Promise<CryptoKey> {
  const binary = atob(pkcs8Base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return crypto.subtle.importKey('pkcs8', bytes, { name: 'Ed25519' }, false, ['sign']);
}
