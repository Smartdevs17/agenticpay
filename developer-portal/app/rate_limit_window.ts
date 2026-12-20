/**
 * Developer portal rate-limit window batch evaluation and inspection API (#1731).
 *
 * Exposes plain Web API handlers so Next.js routes and Vitest suites exercise
 * identical behavior:
 *
 *   POST /api/rate-limit-window/evaluate   batch-evaluate keys with 200/207/429/503 semantics
 *   GET  /api/rate-limit-window?key=...    inspect remaining sliding-window budget
 */
import {
  RateLimitWindowError,
  SlidingRateLimitWindow,
  type RateLimitBatchItem,
} from '../../packages/agent-sdk/rate_limit_window/index.js';

export const MAX_RATE_LIMIT_PORTAL_BODY_BYTES = 16 * 1024;

export interface RateLimitPortalActor {
  id: string;
  role: 'operator' | 'admin';
}

export interface RateLimitPortalDeps {
  limiter: SlidingRateLimitWindow;
  authenticate(request: Request): Promise<RateLimitPortalActor | null>;
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

export async function evaluateRateLimitBatch(
  request: Request,
  deps: RateLimitPortalDeps,
): Promise<Response> {
  const actor = await deps.authenticate(request);
  if (!actor) {
    return jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'sign in required' } });
  }

  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_RATE_LIMIT_PORTAL_BODY_BYTES) {
    return jsonResponse(413, { error: { code: 'REQUEST_TOO_LARGE', message: 'body exceeds 16 KiB limit' } });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return jsonResponse(400, { error: { code: 'INVALID_JSON', message: 'malformed JSON body' } });
  }

  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { items?: unknown }).items)) {
    return jsonResponse(422, { error: { code: 'INVALID_BATCH', message: 'body must include an items array' } });
  }

  const correlationId = request.headers.get('x-trace-id') ?? request.headers.get('x-request-id') ?? undefined;
  try {
    const batch = await deps.limiter.evaluateBatch(
      (parsed as { items: RateLimitBatchItem[] }).items,
      correlationId,
    );
    const maxRetryAfter = batch.results.reduce((max, r) => Math.max(max, r.retryAfterSeconds), 0);
    const minRemaining = batch.results.reduce(
      (min, r) => (r.status === 'allowed' ? Math.min(min, r.remaining) : min),
      deps.limiter.policy.limit,
    );
    const headers: Record<string, string> = {
      'x-ratelimit-limit': String(deps.limiter.policy.limit),
      'x-ratelimit-remaining': String(batch.allowedCount > 0 ? minRemaining : 0),
    };
    if (maxRetryAfter > 0) headers['retry-after'] = String(maxRetryAfter);

    return jsonResponse(batch.httpStatus, { actorId: actor.id, ...batch }, headers);
  } catch (error) {
    if (error instanceof RateLimitWindowError) {
      return jsonResponse(422, { error: { code: error.code, message: error.message } });
    }
    throw error;
  }
}

export async function inspectRateLimitWindow(
  request: Request,
  deps: RateLimitPortalDeps,
): Promise<Response> {
  const actor = await deps.authenticate(request);
  if (!actor) {
    return jsonResponse(401, { error: { code: 'UNAUTHENTICATED', message: 'sign in required' } });
  }

  const url = new URL(request.url);
  const key = url.searchParams.get('key')?.trim();
  if (!key) {
    return jsonResponse(422, { error: { code: 'INVALID_QUERY', message: 'key query parameter is required' } });
  }

  const state = await deps.limiter.inspectKey(key);
  return jsonResponse(200, state, {
    'x-ratelimit-limit': String(state.limit),
    'x-ratelimit-remaining': String(state.remaining),
    'x-ratelimit-reset': String(Math.ceil(state.resetAt / 1000)),
  });
}
