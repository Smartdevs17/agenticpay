/**
 * Provider failover token issuer (#1837).
 *
 * An operator holding the `provider:failover:execute` role asks the edge for a
 * token that authorises exactly one failover: one payment, from one provider to
 * another, executed by one address. The token is Ed25519-signed, lives for at
 * most two minutes and carries a single-use `jti`. The escrow signer
 * (`contracts/escrow/provider_failover.ts`) verifies it before it signs the
 * EIP-712 FailoverIntent that `ProviderFailover.sol` executes, so a leaked token
 * cannot move a different payment, retarget a provider or be replayed.
 */
import { readRequestBodyWithinLimit } from '../../requestBody';

export const FAILOVER_TOKEN_ISSUER = 'agenticpay-failover-worker';
export const FAILOVER_TOKEN_AUDIENCE = 'agenticpay-escrow-signer';
export const FAILOVER_TOKEN_SCOPE = 'provider:failover:execute';
export const FAILOVER_TOKEN_TYPE = 'failover+jwt';
export const DEFAULT_FAILOVER_TOKEN_TTL_SECONDS = 60;
export const MAX_FAILOVER_TOKEN_TTL_SECONDS = 120;
const MAX_BODY_BYTES = 4 * 1024;

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const ZERO_BYTES32 = `0x${'0'.repeat(64)}`;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS = `0x${'0'.repeat(40)}`;
const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;

export interface ProviderFailoverEnv {
  /** Base64 PKCS#8 Ed25519 private key. */
  PROVIDER_FAILOVER_TOKEN_PRIVATE_KEY?: string;
  /** Key id published with the matching public key; rotate by changing both. */
  PROVIDER_FAILOVER_TOKEN_KEY_ID?: string;
  /** Requested lifetime; clamped to MAX_FAILOVER_TOKEN_TTL_SECONDS. */
  PROVIDER_FAILOVER_TOKEN_TTL_SECONDS?: string;
}

export interface ProviderFailoverRequest {
  paymentId: string;
  fromProvider: string;
  toProvider: string;
  executor: string;
}

export interface ProviderFailoverTokenClaims extends ProviderFailoverRequest {
  iss: typeof FAILOVER_TOKEN_ISSUER;
  aud: typeof FAILOVER_TOKEN_AUDIENCE;
  scope: typeof FAILOVER_TOKEN_SCOPE;
  sub: string;
  iat: number;
  exp: number;
  jti: string;
}

export type FailoverLogEvent =
  | 'provider_failover.token_issued'
  | 'provider_failover.token_denied'
  | 'provider_failover.signing_unavailable';

export type FailoverLogger = (event: FailoverLogEvent, fields: Record<string, unknown>) => void;

/** Structured JSON line per decision; never includes the token itself. */
export const consoleFailoverLogger: FailoverLogger = (event, fields) => {
  const line = JSON.stringify({ event, ...fields });
  if (event === 'provider_failover.token_issued') console.info(line);
  else if (event === 'provider_failover.signing_unavailable') console.error(line);
  else console.warn(line);
};

const signingKeys = new Map<string, Promise<CryptoKey>>();

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function encodeJson(value: unknown): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function decodeBase64(value: string): ArrayBuffer {
  const binary = atob(value);
  const output = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) output[index] = binary.charCodeAt(index);
  return output.buffer;
}

function signingKey(privateKey: string): Promise<CryptoKey> {
  let key = signingKeys.get(privateKey);
  if (!key) {
    key = crypto.subtle.importKey('pkcs8', decodeBase64(privateKey), { name: 'Ed25519' }, false, ['sign']);
    // Do not cache a rejected import: a fixed secret should work on the next request.
    key.catch(() => signingKeys.delete(privateKey));
    signingKeys.set(privateKey, key);
  }
  return key;
}

/** Same rules as ProviderFailover.sol: non-zero ids, distinct providers, non-zero executor. */
export function validateFailoverRequest(input: unknown): input is ProviderFailoverRequest {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
  const value = input as Record<string, unknown>;
  const keys = Object.keys(value);
  if (keys.length !== 4) return false;
  const { paymentId, fromProvider, toProvider, executor } = value;
  if (
    typeof paymentId !== 'string' || !BYTES32.test(paymentId) || paymentId === ZERO_BYTES32 ||
    typeof fromProvider !== 'string' || !BYTES32.test(fromProvider) || fromProvider === ZERO_BYTES32 ||
    typeof toProvider !== 'string' || !BYTES32.test(toProvider) || toProvider === ZERO_BYTES32 ||
    typeof executor !== 'string' || !ADDRESS.test(executor) || executor === ZERO_ADDRESS
  ) {
    return false;
  }
  return fromProvider.toLowerCase() !== toProvider.toLowerCase();
}

export function failoverTokenTtl(env: ProviderFailoverEnv): number {
  const configured = Number(env.PROVIDER_FAILOVER_TOKEN_TTL_SECONDS ?? DEFAULT_FAILOVER_TOKEN_TTL_SECONDS);
  const ttl = Number.isFinite(configured) && configured >= 1
    ? Math.floor(configured)
    : DEFAULT_FAILOVER_TOKEN_TTL_SECONDS;
  return Math.min(ttl, MAX_FAILOVER_TOKEN_TTL_SECONDS);
}

export async function signProviderFailoverToken(
  env: ProviderFailoverEnv,
  input: ProviderFailoverRequest & { subject: string },
  now = Date.now(),
  jti: string = crypto.randomUUID(),
): Promise<{ token: string; claims: ProviderFailoverTokenClaims }> {
  const kid = env.PROVIDER_FAILOVER_TOKEN_KEY_ID;
  if (!env.PROVIDER_FAILOVER_TOKEN_PRIVATE_KEY || !kid || !KEY_ID.test(kid)) {
    throw new Error('provider failover token signing is not configured');
  }
  const { subject, ...request } = input;
  if (!validateFailoverRequest(request) || !subject || subject.length > 256) {
    throw new Error('invalid provider failover token claims');
  }
  const iat = Math.floor(now / 1000);
  const claims: ProviderFailoverTokenClaims = {
    iss: FAILOVER_TOKEN_ISSUER,
    aud: FAILOVER_TOKEN_AUDIENCE,
    scope: FAILOVER_TOKEN_SCOPE,
    sub: subject,
    paymentId: request.paymentId.toLowerCase(),
    fromProvider: request.fromProvider.toLowerCase(),
    toProvider: request.toProvider.toLowerCase(),
    executor: request.executor.toLowerCase(),
    iat,
    exp: iat + failoverTokenTtl(env),
    jti,
  };
  const header = { alg: 'EdDSA', typ: FAILOVER_TOKEN_TYPE, kid };
  const signingInput = `${encodeJson(header)}.${encodeJson(claims)}`;
  const signature = await crypto.subtle.sign(
    { name: 'Ed25519' },
    await signingKey(env.PROVIDER_FAILOVER_TOKEN_PRIVATE_KEY),
    new TextEncoder().encode(signingInput),
  );
  return { token: `${signingInput}.${encodeBase64Url(new Uint8Array(signature))}`, claims };
}

function deny(
  log: FailoverLogger,
  status: number,
  code: string,
  fields: Record<string, unknown>,
): Response {
  log('provider_failover.token_denied', { code, status, ...fields });
  return Response.json({ error: { code } }, { status, headers: { 'Cache-Control': 'no-store' } });
}

/**
 * POST /api/v1/provider-failover/token
 * Body: { paymentId, fromProvider, toProvider, executor } (bytes32, bytes32, bytes32, address)
 */
export async function handleProviderFailoverToken(
  request: Request,
  env: ProviderFailoverEnv,
  userId: string | null,
  roles: readonly string[] = [],
  log: FailoverLogger = consoleFailoverLogger,
  now: () => number = Date.now,
): Promise<Response> {
  if (request.method !== 'POST') {
    return Response.json({ error: { code: 'METHOD_NOT_ALLOWED' } }, { status: 405, headers: { Allow: 'POST' } });
  }
  if (!userId) return deny(log, 401, 'AUTHENTICATION_REQUIRED', {});
  if (!roles.includes(FAILOVER_TOKEN_SCOPE)) {
    return deny(log, 403, 'INSUFFICIENT_FAILOVER_SCOPE', { sub: userId });
  }
  const body = await readRequestBodyWithinLimit(request, MAX_BODY_BYTES);
  if (body === 'too-large') return deny(log, 413, 'REQUEST_TOO_LARGE', { sub: userId });
  if (!body) return deny(log, 400, 'INVALID_FAILOVER_REQUEST', { sub: userId });

  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return deny(log, 400, 'INVALID_FAILOVER_REQUEST', { sub: userId });
  }
  if (!validateFailoverRequest(input)) return deny(log, 400, 'INVALID_FAILOVER_REQUEST', { sub: userId });

  try {
    const { token, claims } = await signProviderFailoverToken(env, { ...input, subject: userId }, now());
    log('provider_failover.token_issued', {
      sub: userId,
      jti: claims.jti,
      kid: env.PROVIDER_FAILOVER_TOKEN_KEY_ID,
      paymentId: claims.paymentId,
      fromProvider: claims.fromProvider,
      toProvider: claims.toProvider,
      executor: claims.executor,
      ttlSeconds: claims.exp - claims.iat,
    });
    return Response.json(
      { data: { token, tokenType: 'Bearer', expiresAt: claims.exp, scope: FAILOVER_TOKEN_SCOPE } },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    log('provider_failover.signing_unavailable', {
      sub: userId,
      reason: error instanceof Error ? error.message : 'unknown',
    });
    return Response.json(
      { error: { code: 'FAILOVER_SIGNING_UNAVAILABLE' } },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
