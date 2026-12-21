/**
 * Session refresh with webhook fan-out (#1754).
 *
 * `runSessionRefreshJob` serves `POST /api/v1/auth/refresh` at the edge. The
 * backend is the only place that rotates tokens; once it has saved the new
 * ones, the client gets them and a `session.refreshed` event goes to the
 * backend's webhook sender. A reused token that ended a live session produces
 * `session.compromised` instead.
 *
 * A webhook problem never fails or delays a refresh: by then the old token is
 * spent, so an error would sign the user out. Each event is stored in KV before
 * the first send and removed once the sender has given a final answer.
 * `retrySessionEvents` runs on the worker's cron and sends what is left.
 */
import {
  MAX_SESSION_REFRESH_BYTES,
  SESSION_REFRESH_PATH,
  parseSessionEvent,
  parseSessionRefreshRefusal,
  parseSessionRefreshRequest,
  parseSessionTokens,
  parseTokenFamily,
  type SessionEvent,
  type SessionEventType,
  type SessionRefreshRefusal,
  type TokenFamily,
} from '../../../../packages/payment-types/session_refresh';
import { createEdgeErrorResponse } from '../../errors';
import { readRequestBodyWithinLimit } from '../../requestBody';
import { backendFetch, type ServiceAuthEnv } from '../../serviceAuth';

export const WEBHOOK_EVENTS_PATH = '/api/v1/webhooks/events';
export const PENDING_EVENT_PREFIX = 'session-refresh:event:';
export const PENDING_EVENT_TTL_SECONDS = 3 * 24 * 60 * 60;
/** Low because these calls share the backend's per-IP request limit (100 per 15 minutes) with live refreshes. */
export const MAX_EVENTS_PER_RUN = 10;

/** Well under the backend's 10 s reuse window, so a client's retry after a timeout is not taken for theft. */
const TIMEOUT_MS = 5_000;

export interface PendingEventStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; limit: number }): Promise<{ keys: { name: string }[]; list_complete: boolean }>;
}

export interface SessionRefreshEnv extends ServiceAuthEnv {
  API_BASE_URL?: string;
  EDGE_CACHE: PendingEventStore;
}

type LogLevel = 'info' | 'warn' | 'error';

export interface SessionRefreshDeps {
  /** Keeps the worker alive for the webhook after the response is sent. Without it the job waits. */
  waitUntil?: (work: Promise<unknown>) => void;
  log?: (line: string, level: LogLevel) => void;
  now?: () => number;
}

type RequestOutcome = SessionRefreshRefusal | 'refreshed' | 'invalid' | 'refused' | 'upstream_error' | 'timeout';

/** Everything except `retry` is final: the event is not sent again. */
export type SendOutcome = 'accepted' | 'duplicate' | 'no_endpoint' | 'rejected' | 'retry';

export interface RetrySummary {
  found: number;
  sent: number;
  /** Dropped because the merchant has no endpoint registered. */
  noEndpoint: number;
  dropped: number;
  waiting: number;
  /** More events are stored than one run handles. */
  more: boolean;
}

const logToConsole = (line: string, level: LogLevel): void => console[level](line);

const apiUrl = (env: SessionRefreshEnv, path: string): string =>
  `${(env.API_BASE_URL ?? 'http://localhost:3001').replace(/\/+$/, '')}${path}`;

export async function runSessionRefreshJob(
  request: Request,
  env: SessionRefreshEnv,
  deps: SessionRefreshDeps = {},
): Promise<Response> {
  const log = deps.log ?? logToConsole;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const traceId = request.headers.get('cf-ray') ?? crypto.randomUUID();

  const finish = (response: Response, outcome: RequestOutcome, level: LogLevel): Response => {
    response.headers.set('X-Trace-Id', traceId);
    response.headers.set('Cache-Control', 'no-store');
    log(
      JSON.stringify({
        event: 'session_refresh.request',
        outcome,
        status: response.status,
        durationMs: now() - startedAt,
        traceId,
      }),
      level,
    );
    return response;
  };
  const reject = (status: number, message: string): Response =>
    finish(
      createEdgeErrorResponse(
        { code: 'ERR_VALIDATION_FAILED', message, status, requestId: traceId },
        status === 405 ? { Allow: 'POST' } : {},
      ),
      'invalid',
      'warn',
    );
  const unavailable = (status: number, outcome: RequestOutcome, message: string): Response =>
    finish(createEdgeErrorResponse({ code: 'ERR_INTERNAL', message, status, requestId: traceId }), outcome, 'error');

  if (request.method !== 'POST') return reject(405, 'Use POST');
  const bytes = await readRequestBodyWithinLimit(request, MAX_SESSION_REFRESH_BYTES);
  if (bytes === 'too-large') return reject(413, `Request body exceeds ${MAX_SESSION_REFRESH_BYTES} bytes`);
  const refresh = parseSessionRefreshRequest(parseJson(bytes));
  if (!refresh) return reject(400, 'Body must be { "refreshToken": "<token>" }');

  const headers = new Headers({ 'Content-Type': 'application/json', 'X-Trace-Id': traceId });
  // The backend's IP rules must see the caller's address, not the worker's.
  const clientIp = request.headers.get('cf-connecting-ip');
  if (clientIp) {
    headers.set('X-Forwarded-For', clientIp);
    headers.set('X-Real-IP', clientIp);
  }

  let upstream: Response;
  let body: unknown;
  try {
    upstream = await backendFetch(env, apiUrl(env, SESSION_REFRESH_PATH), {
      scopes: ['edge:proxy', 'edge:forward-client-ip'],
      method: 'POST',
      headers,
      body: JSON.stringify(refresh),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    body = parseJson(new Uint8Array(await upstream.arrayBuffer()));
  } catch (error) {
    return (error as { name?: string } | null)?.name === 'TimeoutError'
      ? unavailable(504, 'timeout', 'Session refresh timed out')
      : unavailable(502, 'upstream_error', 'Session refresh is unavailable');
  }

  const notify = async (type: SessionEventType, family: TokenFamily): Promise<void> => {
    const event: SessionEvent = {
      id: crypto.randomUUID(),
      type,
      occurredAt: new Date(now()).toISOString(),
      ...family,
    };
    const work = storeAndSend(event, env, traceId, deps);
    if (deps.waitUntil) deps.waitUntil(work);
    else await work;
  };

  if (upstream.ok) {
    const tokens = parseSessionTokens(body);
    if (!tokens) return unavailable(502, 'upstream_error', 'Session refresh is unavailable');
    const family = parseTokenFamily((body as { family?: unknown }).family);
    if (family) await notify('session.refreshed', family);
    return finish(Response.json(tokens, { headers: { 'Access-Control-Allow-Origin': '*' } }), 'refreshed', 'info');
  }

  const { error } = (body ?? {}) as {
    error?: { code?: string; message?: string; retryAfter?: number; details?: { reason?: unknown; family?: unknown } };
  };
  const reason = parseSessionRefreshRefusal(error?.details?.reason);
  // Besides a refused token, only a blocked address (403) and a rate limit (429) are about the client. Any other
  // error is the backend's own, whatever its status: it reports database outages as 400 and a bad service key as 401.
  if (!error?.message || !(reason || upstream.status === 403 || upstream.status === 429)) {
    return unavailable(502, 'upstream_error', 'Session refresh is unavailable');
  }
  // The backend names the family only when this request ended a live session.
  const family = reason === 'family_compromised' ? parseTokenFamily(error.details?.family) : null;
  if (family) await notify('session.compromised', family);

  const retryAfter = upstream.headers.get('retry-after');
  return finish(
    createEdgeErrorResponse(
      {
        code: error.code,
        message: error.message,
        status: upstream.status,
        details: reason ? { reason } : undefined,
        requestId: traceId,
        retryAfter: error.retryAfter ?? (Number(retryAfter) || undefined),
      },
      retryAfter ? { 'Retry-After': retryAfter } : {},
    ),
    reason ?? 'refused',
    'warn',
  );
}

/** Sends the events a refresh could not deliver. Run from the worker's cron. */
export async function retrySessionEvents(env: SessionRefreshEnv, deps: SessionRefreshDeps = {}): Promise<RetrySummary> {
  const log = deps.log ?? logToConsole;
  // Keys start with the event time, so the oldest events come first.
  const page = await env.EDGE_CACHE.list({ prefix: PENDING_EVENT_PREFIX, limit: MAX_EVENTS_PER_RUN });
  const summary: RetrySummary = {
    found: page.keys.length,
    sent: 0,
    noEndpoint: 0,
    dropped: 0,
    waiting: 0,
    more: !page.list_complete,
  };

  const retryOne = async (key: string): Promise<void> => {
    const stored = await env.EDGE_CACHE.get(key);
    if (stored === null) return; // Finished since the list was read.
    const event = parseSessionEvent(parseJson(new TextEncoder().encode(stored)));
    if (!event) {
      await env.EDGE_CACHE.delete(key);
      summary.dropped += 1;
      return;
    }
    const outcome = await sendAndSettle(key, event, env, crypto.randomUUID(), 'retry', deps);
    if (outcome === 'retry') summary.waiting += 1;
    else if (outcome === 'rejected') summary.dropped += 1;
    else if (outcome === 'no_endpoint') summary.noEndpoint += 1;
    else summary.sent += 1;
  };

  const results = await Promise.allSettled(page.keys.map(({ name }) => retryOne(name)));
  // A KV failure leaves that event stored for the next run.
  summary.waiting += results.filter(({ status }) => status === 'rejected').length;

  const level = summary.dropped > 0 || summary.more ? 'warn' : 'info';
  if (summary.found > 0) log(JSON.stringify({ event: 'session_refresh.retry_run', ...summary }), level);
  return summary;
}

/** Never rejects: the refresh this belongs to has already succeeded or been refused. */
async function storeAndSend(
  event: SessionEvent,
  env: SessionRefreshEnv,
  traceId: string,
  deps: SessionRefreshDeps,
): Promise<void> {
  const log = deps.log ?? logToConsole;
  const key = `${PENDING_EVENT_PREFIX}${event.occurredAt}:${event.id}`;
  const logStoreFailure = (error: unknown): void =>
    log(
      JSON.stringify({ event: 'session_refresh.event_store', outcome: 'error', eventId: event.id, error: String(error), traceId }),
      'error',
    );

  try {
    await env.EDGE_CACHE.put(key, JSON.stringify(event), { expirationTtl: PENDING_EVENT_TTL_SECONDS });
  } catch (error) {
    logStoreFailure(error); // The event still gets the one attempt below.
  }
  try {
    await sendAndSettle(key, event, env, traceId, 'first', deps);
  } catch (error) {
    logStoreFailure(error); // Sent but not removed: the retry sends the same id, which the sender drops.
  }
}

async function sendAndSettle(
  key: string,
  event: SessionEvent,
  env: SessionRefreshEnv,
  traceId: string,
  attempt: 'first' | 'retry',
  deps: SessionRefreshDeps,
): Promise<SendOutcome> {
  const { outcome, status } = await sendEvent(event, env, traceId);
  const level = outcome === 'rejected' ? 'error' : outcome === 'retry' ? 'warn' : 'info';
  (deps.log ?? logToConsole)(
    JSON.stringify({ event: 'session_refresh.webhook', type: event.type, eventId: event.id, outcome, status, attempt, traceId }),
    level,
  );
  if (outcome !== 'retry') await env.EDGE_CACHE.delete(key);
  return outcome;
}

/** Hands one event to the backend's webhook sender, which signs it and retries delivery to the merchant. */
async function sendEvent(
  event: SessionEvent,
  env: SessionRefreshEnv,
  traceId: string,
): Promise<{ outcome: SendOutcome; status?: number }> {
  const { type, ...payload } = event;
  try {
    const response = await backendFetch(env, apiUrl(env, WEBHOOK_EVENTS_PATH), {
      scopes: ['edge:proxy'],
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Trace-Id': traceId },
      body: JSON.stringify({ merchantId: event.tenantId, type, payload, idempotencyKey: event.id }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const { status } = response;
    if (response.ok) return { outcome: 'accepted', status };
    if (status === 409) {
      // The sender answers 409 both for an event it already has, which it returns, and for a merchant without an endpoint.
      const body = parseJson(new Uint8Array(await response.arrayBuffer())) as { error?: { details?: unknown } } | undefined;
      return { outcome: body?.error?.details ? 'duplicate' : 'no_endpoint', status };
    }
    // 400 is the only other answer about the event itself. The rest, such as an expired service key, can be put right.
    return { outcome: status === 400 ? 'rejected' : 'retry', status };
  } catch {
    return { outcome: 'retry' };
  }
}

function parseJson(bytes: Uint8Array | undefined): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}
