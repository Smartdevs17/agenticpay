/**
 * Edge job that replays or discards dead-lettered webhook deliveries (#1831).
 *
 * The job acts only on a step-up grant minted by the developer portal after
 * the operator passed its WebAuthn step-up gate (see
 * `developer-portal/app/webhook_delivery/grant.ts`). It checks, in order:
 *
 *   - the grant's HMAC (constant-time, via Web Crypto) and version;
 *   - issuer and audience;
 *   - lifetime: not expired, not issued in the future, at most 120 s long;
 *   - step-up freshness: the passkey assertion is at most 5 minutes old;
 *   - binding: the request's action and delivery id equal the grant's;
 *   - single use: the grant's `jti` has not been seen before.
 *
 * Only then does it call the backend's DLQ endpoint, forwarding the operator
 * and credential ids for the audit trail. Every decision is logged as one
 * structured `webhook_delivery.job` line.
 *
 * The `jti` store uses KV. KV is eventually consistent, so two copies of the
 * same grant racing within a few hundred milliseconds across colos could both
 * pass; the grant's 60 s lifetime, its binding to one delivery and the
 * backend's idempotent replay bound that window. Deployments that need strict
 * once-only semantics can pass a Durable Object-backed `ReplayStore`.
 */
import { readRequestBodyWithinLimit } from '../requestBody';

export const WEBHOOK_DELIVERY_PATH = '/api/v1/webhook-delivery';
export const GRANT_ISSUER = 'agenticpay-developer-portal';
export const GRANT_AUDIENCE = 'agenticpay-webhook-delivery';
export const MAX_GRANT_LIFETIME_SECONDS = 120;
export const MAX_STEP_UP_AGE_SECONDS = 5 * 60;
export const CLOCK_SKEW_SECONDS = 30;
const MIN_SECRET_LENGTH = 32;
const MAX_BODY_BYTES = 1024;
const MAX_TOKEN_LENGTH = 2048;
const DELIVERY_ID = /^[A-Za-z0-9_-]{1,128}$/;
const OPAQUE_ID = /^[A-Za-z0-9:@._-]{1,256}$/;

export type WebhookDeliveryAction = 'replay' | 'discard';

export interface ReplayStore {
  /** True when `jti` was already used; records it otherwise. */
  seen(jti: string, ttlSeconds: number): Promise<boolean>;
}

interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export function kvReplayStore(kv: KvLike): ReplayStore {
  return {
    async seen(jti, ttlSeconds) {
      const key = `webhook-delivery-grant:${jti}`;
      if ((await kv.get(key)) !== null) return true;
      // KV requires a TTL of at least 60 s.
      await kv.put(key, '1', { expirationTtl: Math.max(60, Math.ceil(ttlSeconds)) });
      return false;
    },
  };
}

export interface WebhookDeliveryEnv {
  API_BASE_URL?: string;
  WEBHOOK_DELIVERY_GRANT_SECRET?: string;
  /** Service credential the backend expects for DLQ operations. */
  WEBHOOK_DELIVERY_BACKEND_TOKEN?: string;
  EDGE_CACHE?: KvLike;
}

export interface WebhookDeliveryDeps {
  replayStore?: ReplayStore;
  fetcher?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

interface GrantClaims {
  v: number;
  iss: string;
  aud: string;
  sub: string;
  cred: string;
  sid: string;
  auth_time: number;
  act: WebhookDeliveryAction;
  dly: string;
  jti: string;
  iat: number;
  exp: number;
}

type Rejection =
  | 'METHOD_NOT_ALLOWED'
  | 'NOT_CONFIGURED'
  | 'GRANT_MISSING'
  | 'GRANT_MALFORMED'
  | 'GRANT_SIGNATURE_INVALID'
  | 'GRANT_AUDIENCE_INVALID'
  | 'GRANT_EXPIRED'
  | 'GRANT_NOT_YET_VALID'
  | 'GRANT_TOO_LONG_LIVED'
  | 'STEP_UP_STALE'
  | 'GRANT_BINDING_MISMATCH'
  | 'GRANT_REPLAYED'
  | 'REQUEST_TOO_LARGE'
  | 'INVALID_REQUEST';

const STATUS: Record<Rejection, number> = {
  METHOD_NOT_ALLOWED: 405,
  NOT_CONFIGURED: 503,
  GRANT_MISSING: 401,
  GRANT_MALFORMED: 401,
  GRANT_SIGNATURE_INVALID: 401,
  GRANT_AUDIENCE_INVALID: 401,
  GRANT_EXPIRED: 401,
  GRANT_NOT_YET_VALID: 401,
  GRANT_TOO_LONG_LIVED: 401,
  STEP_UP_STALE: 403,
  GRANT_BINDING_MISMATCH: 403,
  GRANT_REPLAYED: 409,
  REQUEST_TOO_LARGE: 413,
  INVALID_REQUEST: 400,
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function base64UrlDecode(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return null;
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function isClaims(value: unknown): value is GrantClaims {
  if (typeof value !== 'object' || value === null) return false;
  const c = value as Record<string, unknown>;
  const ints = ['v', 'auth_time', 'iat', 'exp'].every((k) => Number.isSafeInteger(c[k]));
  const ids = ['sub', 'cred', 'sid', 'jti'].every((k) => typeof c[k] === 'string' && OPAQUE_ID.test(c[k] as string));
  return (
    ints &&
    ids &&
    typeof c.iss === 'string' &&
    typeof c.aud === 'string' &&
    (c.act === 'replay' || c.act === 'discard') &&
    typeof c.dly === 'string' &&
    DELIVERY_ID.test(c.dly)
  );
}

async function verifyGrant(token: string, secret: string): Promise<GrantClaims | Rejection> {
  if (token.length > MAX_TOKEN_LENGTH) return 'GRANT_MALFORMED';
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return 'GRANT_MALFORMED';
  const claimsBytes = base64UrlDecode(parts[1]);
  const signature = base64UrlDecode(parts[2]);
  if (!claimsBytes || !signature || signature.byteLength !== 32) return 'GRANT_MALFORMED';

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  // subtle.verify compares in constant time.
  const valid = await crypto.subtle.verify(
    'HMAC',
    key,
    signature as BufferSource,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!valid) return 'GRANT_SIGNATURE_INVALID';

  let claims: unknown;
  try {
    claims = JSON.parse(new TextDecoder().decode(claimsBytes));
  } catch {
    return 'GRANT_MALFORMED';
  }
  if (!isClaims(claims) || claims.v !== 1) return 'GRANT_MALFORMED';
  return claims;
}

async function readJob(request: Request): Promise<{ action: WebhookDeliveryAction; deliveryId: string } | Rejection> {
  const bytes = await readRequestBodyWithinLimit(request, MAX_BODY_BYTES);
  if (bytes === 'too-large') return 'REQUEST_TOO_LARGE';
  if (!bytes) return 'INVALID_REQUEST';
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return 'INVALID_REQUEST';
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'INVALID_REQUEST';
  const { action, deliveryId, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return 'INVALID_REQUEST';
  if ((action !== 'replay' && action !== 'discard') || typeof deliveryId !== 'string' || !DELIVERY_ID.test(deliveryId)) {
    return 'INVALID_REQUEST';
  }
  return { action, deliveryId };
}

/**
 * Run one webhook delivery operation authorised by a portal step-up grant.
 * The grant arrives as `Authorization: StepUp <token>`.
 */
export async function runWebhookDeliveryJob(
  request: Request,
  env: WebhookDeliveryEnv,
  deps: WebhookDeliveryDeps = {},
): Promise<Response> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const requestId = request.headers.get('x-request-id') ?? undefined;
  const record = (outcome: 'success' | 'failure', fields: Record<string, unknown>) =>
    log(JSON.stringify({ event: 'webhook_delivery.job', outcome, requestId, ...fields }));
  const reject = (reason: Rejection, fields: Record<string, unknown> = {}) => {
    record('failure', { reason, ...fields });
    return json({ error: { code: reason } }, STATUS[reason]);
  };

  if (request.method !== 'POST') return reject('METHOD_NOT_ALLOWED');

  const secret = env.WEBHOOK_DELIVERY_GRANT_SECRET?.trim();
  const replayStore = deps.replayStore ?? (env.EDGE_CACHE ? kvReplayStore(env.EDGE_CACHE) : undefined);
  if (!secret || secret.length < MIN_SECRET_LENGTH || !replayStore) return reject('NOT_CONFIGURED');

  const authorization = request.headers.get('authorization') ?? '';
  if (!authorization.startsWith('StepUp ')) return reject('GRANT_MISSING');
  const verified = await verifyGrant(authorization.slice('StepUp '.length).trim(), secret);
  if (typeof verified === 'string') return reject(verified);
  const claims = verified;
  const who = { operatorId: claims.sub, credentialId: claims.cred, jti: claims.jti };

  const now = Math.floor((deps.now ?? Date.now)() / 1000);
  if (claims.iss !== GRANT_ISSUER || claims.aud !== GRANT_AUDIENCE) return reject('GRANT_AUDIENCE_INVALID', who);
  if (claims.exp <= now) return reject('GRANT_EXPIRED', who);
  if (claims.iat > now + CLOCK_SKEW_SECONDS) return reject('GRANT_NOT_YET_VALID', who);
  if (claims.exp - claims.iat > MAX_GRANT_LIFETIME_SECONDS || claims.exp <= claims.iat) {
    return reject('GRANT_TOO_LONG_LIVED', who);
  }
  if (claims.auth_time > claims.iat + CLOCK_SKEW_SECONDS || now - claims.auth_time > MAX_STEP_UP_AGE_SECONDS) {
    return reject('STEP_UP_STALE', who);
  }

  const job = await readJob(request);
  if (typeof job === 'string') return reject(job, who);
  if (job.action !== claims.act || job.deliveryId !== claims.dly) return reject('GRANT_BINDING_MISMATCH', who);

  // Spend the grant last, so a request rejected above does not burn it.
  if (await replayStore.seen(claims.jti, claims.exp - now + CLOCK_SKEW_SECONDS)) {
    return reject('GRANT_REPLAYED', who);
  }

  const apiBase = (env.API_BASE_URL ?? 'http://localhost:3001').replace(/\/+$/, '');
  const id = encodeURIComponent(job.deliveryId);
  const url = job.action === 'replay' ? `${apiBase}/api/v1/webhooks/dlq/${id}/replay` : `${apiBase}/api/v1/webhooks/dlq/${id}`;
  const headers = new Headers({
    'Content-Type': 'application/json',
    'X-Operator-Id': claims.sub,
    'X-Step-Up-Credential': claims.cred,
    'X-Request-Id': requestId ?? claims.jti,
  });
  if (env.WEBHOOK_DELIVERY_BACKEND_TOKEN) headers.set('Authorization', `Bearer ${env.WEBHOOK_DELIVERY_BACKEND_TOKEN}`);

  let response: Response;
  try {
    response = await (deps.fetcher ?? fetch)(url, {
      method: job.action === 'replay' ? 'POST' : 'DELETE',
      headers,
    });
  } catch {
    record('failure', { reason: 'BACKEND_UNAVAILABLE', action: job.action, deliveryId: job.deliveryId, ...who });
    return json({ error: { code: 'WEBHOOK_DELIVERY_UNAVAILABLE' } }, 502);
  }

  record(response.ok ? 'success' : 'failure', {
    action: job.action,
    deliveryId: job.deliveryId,
    status: response.status,
    ...who,
  });
  return new Response(await response.arrayBuffer(), {
    status: response.status,
    headers: {
      'Content-Type': response.headers.get('content-type') ?? 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}
