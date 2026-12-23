import { createEdgeErrorResponse } from '../errors';
import { readRequestBodyWithinLimit } from '../requestBody';
import { backendFetch, type ServiceAuthEnv } from '../serviceAuth';
import {
  MAX_REQUEST_BYTES,
  MERCHANT_DASHBOARD_METRIC_PATH,
  describeIssues,
  merchantDashboardMetricRequestSchema,
  type ValidationIssue,
} from '../../../backend/src/merchant_dashboard_metric/contract';

const WORKER_SCOPES = ['edge:proxy', 'edge:forward-client-ip'];
const DEFAULT_TIMEOUT_MS = 5_000;

export interface MerchantDashboardMetricEnv extends ServiceAuthEnv {
  API_BASE_URL?: string;
}

export type Outcome = 'ok' | 'invalid' | 'upstream_error' | 'timeout';

export interface MerchantDashboardMetricOptions {
  log?: (line: string, outcome: Outcome) => void;
  now?: () => number;
  timeoutMs?: number;
}

function logByOutcome(line: string, outcome: Outcome): void {
  if (outcome === 'ok') console.info(line);
  else if (outcome === 'invalid') console.warn(line);
  else console.error(line);
}

/**
 * Validates one dashboard metric action at the edge, then forwards it to the
 * backend with the caller's credentials. Every request ends with one JSON log
 * line and an X-Trace-Id header the backend also logs.
 */
export async function handleMerchantDashboardMetric(
  request: Request,
  env: MerchantDashboardMetricEnv,
  options: MerchantDashboardMetricOptions = {},
): Promise<Response> {
  const now = options.now ?? Date.now;
  const log = options.log ?? logByOutcome;
  const startedAt = now();
  const traceId = request.headers.get('cf-ray') ?? crypto.randomUUID();

  const finish = (response: Response, action: string, outcome: Outcome): Response => {
    response.headers.set('X-Trace-Id', traceId);
    response.headers.set('Cache-Control', 'no-store');
    log(
      JSON.stringify({
        event: 'merchant_dashboard_metric.action',
        action,
        outcome,
        status: response.status,
        durationMs: now() - startedAt,
        traceId,
      }),
      outcome,
    );
    return response;
  };

  // The HTTP status tells 400, 405 and 413 apart; the code is the registry's one for bad requests.
  const reject = (status: number, message: string, details?: ValidationIssue[]): Response =>
    finish(
      createEdgeErrorResponse(
        { code: 'ERR_VALIDATION_FAILED', message, status, details, requestId: traceId },
        status === 405 ? { Allow: 'POST' } : {},
      ),
      'unknown',
      'invalid',
    );

  if (request.method !== 'POST') return reject(405, 'Use POST');

  const bytes = await readRequestBodyWithinLimit(request, MAX_REQUEST_BYTES);
  if (bytes === 'too-large') {
    return reject(413, `Request body exceeds ${MAX_REQUEST_BYTES} bytes`);
  }

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array()));
  } catch {
    return reject(400, 'Request body must be JSON');
  }

  const parsed = merchantDashboardMetricRequestSchema.safeParse(body);
  if (!parsed.success) {
    return reject(400, 'Invalid merchant dashboard metric request', describeIssues(parsed.error));
  }
  const { action } = parsed.data;

  const headers = new Headers({ 'Content-Type': 'application/json', 'X-Trace-Id': traceId });
  const authorization = request.headers.get('authorization');
  if (authorization) headers.set('Authorization', authorization);
  // The backend's IP allowlist must see the caller's address, not the worker's.
  const clientIp = request.headers.get('cf-connecting-ip');
  if (clientIp) {
    headers.set('X-Forwarded-For', clientIp);
    headers.set('X-Real-IP', clientIp);
  }
  const apiBase = (env.API_BASE_URL ?? 'http://localhost:3001').replace(/\/+$/, '');

  try {
    const upstream = await backendFetch(env, `${apiBase}${MERCHANT_DASHBOARD_METRIC_PATH}`, {
      scopes: WORKER_SCOPES,
      method: 'POST',
      headers,
      // Forward the parsed request so defaults (e.g. months) are already applied.
      body: JSON.stringify(parsed.data),
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    const responseBody = await upstream.arrayBuffer();
    const response = new Response(responseBody, {
      status: upstream.status,
      headers: { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' },
    });
    return finish(response, action, upstream.ok ? 'ok' : 'upstream_error');
  } catch (error) {
    const timedOut = (error as { name?: string } | null)?.name === 'TimeoutError';
    const response = createEdgeErrorResponse({
      code: 'ERR_INTERNAL',
      message: timedOut ? 'Merchant dashboard metrics timed out' : 'Merchant dashboard metrics are unavailable',
      status: timedOut ? 504 : 502,
      requestId: traceId,
    });
    return finish(response, action, timedOut ? 'timeout' : 'upstream_error');
  }
}
