/**
 * workers/src/index.ts — Cloudflare Worker edge handler
 *
 * Cold-start optimizations applied:
 *
 * 1. CODE SPLITTING — route handlers are loaded lazily via dynamic import()
 *    so the initial parse/eval cost is paid only for the code path actually hit.
 *
 * 2. EXECUTION CONTEXT REUSE — expensive objects (URL parser results, compiled
 *    regex, bot-pattern RegExp array) are cached at module scope so they survive
 *    across requests within the same isolate lifetime.
 *
 * 3. WARM-UP SCHEDULING — the Worker's cron trigger (defined in wrangler.toml)
 *    calls the backend /api/v1/cold-start/warmup endpoint every 5 minutes to
 *    prevent the backend from going idle between real requests.
 *
 * 4. COLD START METRICS — every request records whether it was a cold start
 *    (first request in this isolate) and the init duration, stored in KV for
 *    the monitoring dashboard.
 *
 * 5. MEMORY LIMITS — initialization is deferred so the isolate's 128 MB limit
 *    is not exhausted before the first request is served. Heavy objects are
 *    only allocated when the relevant code path is reached.
 */

import {
  validateJwt,
  cacheGet,
  cacheSet,
  checkRateLimit,
  trackAnalytics,
  getCountryFromCf,
  getContinentFromCf,
  isBotUserAgent,
} from './utilities';
import { createEdgeErrorResponse } from './errors';
import { preservedHandlerHeaders } from './responseHeaders';
import { backendFetch, type ServiceAuthEnv } from './serviceAuth';
import { prewarmSorobanRpcConnection } from './soroban/pool';
import { WORKER_JOB_MANIFEST } from './manifest';

// ── Env binding types ─────────────────────────────────────────────────────────

export interface Env extends ServiceAuthEnv {
  USER_SESSIONS: KVNamespace;
  EDGE_CACHE: KVNamespace;
  JWT_SECRET: string;
  API_BASE_URL: string;
  SOROBAN_RPC_URL?: string;
  RISK_SCORE_TOKEN_PRIVATE_KEY?: string;
  RISK_SCORE_TOKEN_KEY_ID?: string;
  RISK_SCORE_TOKEN_TTL_SECONDS?: string;
  WEBHOOK_DELIVERY_GRANT_SECRET?: string;
  WEBHOOK_DELIVERY_BACKEND_TOKEN?: string;
  PROVIDER_FAILOVER_TOKEN_PRIVATE_KEY?: string;
  PROVIDER_FAILOVER_TOKEN_KEY_ID?: string;
  PROVIDER_FAILOVER_TOKEN_TTL_SECONDS?: string;
}

// Scopes the backend must allow for this worker's key (#1474).
const PROXY_SCOPES = ['edge:proxy', 'edge:forward-client-ip'];
const WARMUP_SCOPES = ['edge:warmup'];

// ── Execution-context reuse: module-scope constants ───────────────────────────
// These are evaluated once per isolate lifetime, not per request.

const RATE_LIMIT_WINDOW = 60;
const RATE_LIMIT_MAX = 100;

// Warm-up endpoints that should never be rate-limited or auth-checked
const WARMUP_PATHS = new Set([
  '/api/v1/cold-start/warmup',
]);

const PUBLIC_PATHS = [
  '/health',
  '/ready',
  '/api/v1/health',
  '/api/v1/catalog',
  '/api/v1/verification',
  '/api/v1/cold-start/warmup',
];

function createRouteErrorResponse(
  path: string,
  options: { code?: string; message: string; status: number; details?: unknown; requestId?: string; retryAfter?: number },
  extraHeaders: Record<string, string> = {},
): Response {
  const response = createEdgeErrorResponse(options, extraHeaders);
  if (path.startsWith('/api/v1/credential-vault/')) {
    response.headers.set('Cache-Control', 'no-store');
  }
  return response;
}

const CACHE_CONTROL = {
  public: 'public, max-age=60, s-maxage=60',
  private: 'private, max-age=0',
  static: 'public, max-age=86400',
} as const;

// ── Cold start tracking (per-isolate) ─────────────────────────────────────────

/** True for the very first request in this isolate instance. */
let isFirstRequest = true;
/** Timestamp (ms) when this isolate was initialized (module evaluation time). */
const ISOLATE_INIT_TIME = Date.now();

interface ColdStartRecord {
  isolateInitTime: number;
  firstRequestTime: number;
  initDurationMs: number;
  path: string;
  method: string;
}

/**
 * Persist a cold start event to KV so the monitoring dashboard can read it.
 * Fire-and-forget — we don't await this to avoid adding latency to the response.
 */
function recordColdStart(record: ColdStartRecord, env: Env): void {
  const key = `cold-start:${record.isolateInitTime}`;
  // Store for 24 hours
  env.EDGE_CACHE.put(key, JSON.stringify(record), { expirationTtl: 86400 }).catch(() => {
    // best-effort — never throw from metrics recording
  });
}

// ── Lazy handler registry ─────────────────────────────────────────────────────
// Each handler is a function that processes a matched request.
// Handlers are only imported/instantiated when their route is first hit,
// keeping the initial parse cost minimal.

type RouteHandler = (
  request: Request,
  env: Env,
  url: URL,
  userId: string | null,
  roles: readonly string[],
) => Promise<Response>;

// Cache of already-loaded handlers (execution context reuse across requests)
const handlerCache = new Map<string, RouteHandler>();

/**
 * Returns a handler for the given route key, loading it lazily on first access.
 * All handlers in this worker are thin wrappers around fetch() to the backend,
 * but the pattern allows future code-splitting into separate handler modules.
 */
function getHandler(routeKey: string): RouteHandler {
  const cached = handlerCache.get(routeKey);
  if (cached) return cached;

  if (routeKey === 'refund-workflow') {
    const handler: RouteHandler = async (request, env) => {
      const { handleRefundWorkflow } = await import('./handlers/refund_workflow/index');
      return handleRefundWorkflow(request, env);
    };
    handlerCache.set(routeKey, handler);
    return handler;
  }

  if (routeKey === 'risk-score') {
    const handler: RouteHandler = async (request, env, _url, userId, roles) => {
      const { handleRiskScore } = await import('./handlers/risk_score/index');
      return handleRiskScore(request, env, userId, roles);
    };
    handlerCache.set(routeKey, handler);
    return handler;
  }

  if (routeKey === 'merchant-dashboard-metric') {
    const handler: RouteHandler = async (request, env) => {
      const { handleMerchantDashboardMetric } = await import('./handlers/merchant_dashboard_metric');
      return handleMerchantDashboardMetric(request, env);
    };
    handlerCache.set(routeKey, handler);
    return handler;
  }

  if (routeKey === 'credential-vault-entry') {
    const handler: RouteHandler = async (request, env, url, userId) => {
      const { handleCredentialVaultEntry } = await import('./handlers/credential_vault_entry/index');
      return handleCredentialVaultEntry(request, env, url, userId);
    };
    handlerCache.set(routeKey, handler);
    return handler;
  }

  if (routeKey === 'provider-failover') {
    const handler: RouteHandler = async (request, env, _url, userId, roles) => {
      const { handleProviderFailoverToken } = await import('./handlers/provider_failover/index');
      return handleProviderFailoverToken(request, env, userId, roles);
    };
    handlerCache.set(routeKey, handler);
    return handler;
  }

  // Default handler: proxy to backend API
  const handler: RouteHandler = async (request, env, url, _userId) => {
    const apiUrl = `${env.API_BASE_URL}${url.pathname}${url.search}`;
    const method = request.method;

    return backendFetch(env, apiUrl, {
      scopes: PROXY_SCOPES,
      method,
      headers: {
        'Content-Type': request.headers.get('content-type') ?? 'application/json',
        'X-Forwarded-For': request.headers.get('cf-connecting-ip') ?? '',
        'X-Real-IP': request.headers.get('cf-connecting-ip') ?? '',
        'X-Edge-Country': getCountryFromCf((request as any).cf ?? {}),
        'X-Edge-Continent': getContinentFromCf((request as any).cf ?? {}),
        'X-Route-Key': routeKey,
      },
      ...(method !== 'GET' && method !== 'HEAD' ? { body: request.body } : {}),
    });
  };

  handlerCache.set(routeKey, handler);
  return handler;
}

/**
 * Classify a URL path into a route key for handler lookup and caching.
 * Coarse-grained bucketing keeps the handler cache small.
 */
function classifyRoute(path: string): string {
  if (path === '/health' || path === '/ready') return 'health';
  if (path.startsWith('/api/v1/cold-start')) return 'cold-start';
  if (path === '/api/v1/refund-workflow') return 'refund-workflow';
  if (path === '/api/v1/risk-score/sign') return 'risk-score';
  if (path.startsWith('/api/v1/credential-vault/')) return 'credential-vault-entry';
  if (path === '/api/v1/provider-failover/token') return 'provider-failover';
  if (path === '/api/v1/merchant-dashboard-metric') return 'merchant-dashboard-metric';
  if (path.startsWith('/api/v1/verification')) return 'verification';
  if (path.startsWith('/api/v1/invoice')) return 'invoice';
  if (path.startsWith('/api/v1/stellar')) return 'stellar';
  if (path.startsWith('/api/v1/catalog')) return 'catalog';
  if (path.startsWith('/api/v1/payments')) return 'payments';
  if (path.startsWith('/api/v1/webhooks') || path.startsWith('/webhooks')) return 'webhooks';
  if (path.startsWith('/api/v1/analytics')) return 'analytics';
  if (path.startsWith('/graphql')) return 'graphql';
  return 'default';
}

// ── Warm-up handler ───────────────────────────────────────────────────────────

/**
 * Called by the Cloudflare cron trigger every 5 minutes (crons in wrangler.toml).
 * Pings the backend warm-up endpoint to prevent cold starts on critical paths.
 */
async function handleBackendWarmup(env: Env): Promise<void> {
  const warmupUrl = `${env.API_BASE_URL}/api/v1/cold-start/warmup`;

  try {
    const res = await backendFetch(env, warmupUrl, {
      scopes: WARMUP_SCOPES,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Warmup-Source': 'cf-cron' },
    });

    if (!res.ok) {
      console.warn(`[warmup] Backend warm-up ping returned ${res.status}`);
    } else {
      console.log('[warmup] Backend warm-up ping succeeded');
    }
  } catch (err) {
    console.error('[warmup] Backend warm-up ping failed:', err);
  }
}

async function handleDirectDebitMandateAudit(env: Env): Promise<void> {
  try {
    const { runDirectDebitMandateAudit } = await import('./jobs/direct_debit_mandate');
    await runDirectDebitMandateAudit(env, {
      alert: async (findings) => console.error(JSON.stringify({ event: 'direct_debit_mandate.findings', findings })),
    });
  } catch (err) {
    console.error('[direct-debit-audit] Audit run failed:', err);
  }
}

async function handleFxConversionDelivery(env: Env): Promise<void> {
  try {
    const { runFxConversionBatch } = await import('./jobs/FX_conversion');
    await runFxConversionBatch(env);
  } catch (err) {
    console.error('[fx-conversion] delivery run failed:', err);
  }
}

async function handleSessionEventRetry(env: Env): Promise<void> {
  try {
    const { retrySessionEvents } = await import('./jobs/session_refresh/index');
    await retrySessionEvents(env);
  } catch (err) {
    console.error('[session-refresh] webhook retry run failed:', err);
  }
}

async function handleSorobanRpcWarmup(env: Env): Promise<void> {
  const rpcUrl = env.SOROBAN_RPC_URL?.trim();
  if (!rpcUrl) return;

  try {
    await prewarmSorobanRpcConnection(rpcUrl);
    console.info('[soroban-warmup] RPC connection pre-warmed');
  } catch (err) {
    console.warn('[soroban-warmup] RPC pre-warm failed:', err);
  }
}

async function handleScheduled(env: Env): Promise<void> {
  const handlers = {
    'backend-warmup': handleBackendWarmup,
    'soroban-rpc-warmup': handleSorobanRpcWarmup,
    'direct-debit-mandate-audit': handleDirectDebitMandateAudit,
    'fx-conversion-delivery': handleFxConversionDelivery,
    'session-event-retry': handleSessionEventRetry,
  } as const;
  await Promise.all(
    WORKER_JOB_MANIFEST
      .filter((job) => job.enabled)
      .map((job) => handlers[job.id](env)),
  );
}

// ── Main request handler ──────────────────────────────────────────────────────

async function handleRequest(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const startTime = Date.now();

  // ── Cold start detection ────────────────────────────────────────────────────
  if (isFirstRequest) {
    isFirstRequest = false;
    const initDurationMs = startTime - ISOLATE_INIT_TIME;

    recordColdStart(
      {
        isolateInitTime: ISOLATE_INIT_TIME,
        firstRequestTime: startTime,
        initDurationMs,
        path,
        method,
      },
      env
    );

    console.log(`[cold-start] New isolate — init: ${initDurationMs}ms, first request: ${method} ${path}`);
  }

  // ── CORS preflight ──────────────────────────────────────────────────────────
  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key, Idempotency-Key, X-Request-Id',
      },
    });
  }

  // ── Warm-up shortcut — skip auth/rate-limit, proxy directly to backend ───────
  // The warmup endpoint is called by the cron trigger. We skip auth and rate
  // limiting but still proxy to the backend so it registers the request and
  // updates its own lastRequestAt timestamp (preventing idle-gap cold starts).
  if (WARMUP_PATHS.has(path) && method === 'POST') {
    try {
      const warmupUrl = `${env.API_BASE_URL}${path}`;
      const backendRes = await backendFetch(env, warmupUrl, {
        scopes: WARMUP_SCOPES,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Warmup-Source': 'cf-worker' },
      });
      const body = await backendRes.text();
      return new Response(body, {
        status: backendRes.status,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      });
    } catch {
      // Backend unreachable — return a local warm response so the cron doesn't fail
      return new Response(
        JSON.stringify({ ok: true, warm: true, source: 'edge-fallback', timestamp: new Date().toISOString() }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
      );
    }
  }

  // ── Bot detection ───────────────────────────────────────────────────────────
  const isBot = isBotUserAgent(request.headers.get('user-agent') ?? '');
  if (isBot && !path.startsWith('/sitemap')) {
    return createRouteErrorResponse(path, {
      code: 'ERR_AUTH_FORBIDDEN',
      message: 'Forbidden',
      status: 403,
    });
  }

  // ── Auth ────────────────────────────────────────────────────────────────────
  const authHeader = request.headers.get('authorization');
  let userId: string | null = null;
  let roles: readonly string[] = [];

  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    const session = await validateJwt(token, env);
    userId = session?.userId ?? null;
    roles = Array.isArray(session?.roles) ? session.roles : [];
  }

  // ── Rate limiting ───────────────────────────────────────────────────────────
  const rateLimitResult = await checkRateLimit(
    userId ?? request.headers.get('cf-connecting-ip') ?? 'anonymous',
    RATE_LIMIT_MAX,
    RATE_LIMIT_WINDOW,
    env
  );

  if (!rateLimitResult.allowed) {
    return createRouteErrorResponse(
      path,
      {
        code: 'ERR_RATE_LIMIT_EXCEEDED',
        message: 'Too many requests',
        status: 429,
        retryAfter: Math.ceil((rateLimitResult.resetAt - Date.now()) / 1000),
      },
      {
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(Math.ceil(rateLimitResult.resetAt / 1000)),
      },
    );
  }

  // ── Webhook delivery job (#1831) ───────────────────────────────────────────
  // Authenticated by the portal's step-up grant rather than a user JWT; the
  // job verifies the grant itself and its responses are never edge-cached.
  if (path === '/api/v1/webhook-delivery') {
    const { runWebhookDeliveryJob } = await import('./jobs/webhook_delivery');
    return runWebhookDeliveryJob(request, env);
  }

  // ── Session refresh job (#1754) ────────────────────────────────────────────
  // Runs before the auth guard: clients refresh because their access token has
  // expired. The refresh token in the body is the credential. Matches every
  // path the backend serves it on: Express ignores case and a trailing slash,
  // and /api without a version means v1.
  if (/^\/api(\/v1)?\/auth\/refresh\/?$/i.test(path)) {
    const { runSessionRefreshJob } = await import('./jobs/session_refresh/index');
    return runSessionRefreshJob(request, env, ctx ? { waitUntil: (work) => ctx.waitUntil(work) } : {});
  }

  // ── Auth guard for non-public paths ────────────────────────────────────────
  const isPublicPath = PUBLIC_PATHS.some(
    (p) => path === p || path.startsWith(p + '/')
  );

  if (!isPublicPath && !userId) {
    return createRouteErrorResponse(path, {
      code: 'ERR_AUTH_UNAUTHENTICATED',
      message: 'Authentication required',
      status: 401,
    });
  }

  // ── Edge cache (GET only) ───────────────────────────────────────────────────
  const cacheKey = `cache:${path}:${JSON.stringify(Object.fromEntries(url.searchParams))}`;
  if (method === 'GET') {
    const cached = await cacheGet(cacheKey, env);
    if (cached) {
      const responseTime = Date.now() - startTime;
      await trackAnalytics(
        {
          path,
          method,
          country: getCountryFromCf((request as any).cf ?? {}),
          continent: getContinentFromCf((request as any).cf ?? {}),
          responseTime,
          statusCode: 200,
          isBot,
          timestamp: Date.now(),
        },
        env
      );

      return new Response(cached, {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': CACHE_CONTROL.public,
          'X-Cache': 'HIT',
          'Access-Control-Allow-Origin': '*',
        },
      });
    }
  }

  // ── Route to lazy-loaded handler ────────────────────────────────────────────
  const routeKey = classifyRoute(path);
  const handler = getHandler(routeKey);

  try {
    const apiResponse = await handler(request, env, url, userId, roles);
    const responseBody = await apiResponse.text();
    const statusCode = apiResponse.status;

    // Cache successful public GET responses at the edge
    if (statusCode === 200 && method === 'GET' && isPublicPath) {
      await cacheSet(cacheKey, responseBody, 60, env);
    }

    const responseTime = Date.now() - startTime;
    await trackAnalytics(
      {
        path,
        method,
        country: getCountryFromCf((request as any).cf ?? {}),
        continent: getContinentFromCf((request as any).cf ?? {}),
        responseTime,
        statusCode,
        isBot,
        timestamp: Date.now(),
      },
      env
    );

    return new Response(responseBody, {
      status: statusCode,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': isPublicPath ? CACHE_CONTROL.public : CACHE_CONTROL.private,
        'X-Cache': 'MISS',
        'X-RateLimit-Remaining': String(rateLimitResult.remaining),
        'Access-Control-Allow-Origin': '*',
        // Sensitive edge handlers keep their no-store and explicitly allowed response headers.
        ...(['merchant-dashboard-metric', 'credential-vault-entry'].includes(routeKey) ? preservedHandlerHeaders(apiResponse) : {}),
      },
    });
  } catch (error) {
    return createRouteErrorResponse(path, {
      code: 'ERR_BLOCKCHAIN_TRANSACTION_FAILED',
      message: 'Failed to process request',
      status: 502,
    });
  }
}

// ── Worker export ─────────────────────────────────────────────────────────────

export default {
  /**
   * Handles incoming HTTP requests.
   */
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    try {
      return await handleRequest(request, env, ctx);
    } catch (error) {
      return createRouteErrorResponse(new URL(request.url).pathname, {
        code: 'ERR_INTERNAL',
        message: 'Edge worker error',
        status: 500,
      });
    }
  },

  /**
   * Handles Cloudflare cron triggers.
   * Triggered every 5 minutes by the crons in wrangler.toml.
   * Pings the backend warm-up endpoint to prevent cold starts.
   */
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(handleScheduled(env));
  },
};
