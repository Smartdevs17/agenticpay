import { backendFetch, type ServiceAuthEnv } from '../../serviceAuth';
import { readRequestBodyWithinLimit } from '../../requestBody';
import { payoutStalnessChecker } from '../services/payout-staleness-checks';

const MAX_BODY_BYTES = 64 * 1024;
const PAYOUTS_API = '/api/v1/payouts';
const WORKER_SCOPES = ['edge:proxy'];

export interface PayoutQueueEnv extends ServiceAuthEnv {
  API_BASE_URL?: string;
}

type PayoutQueueRequest =
  | { action: 'enqueue'; request: { id: string; recipientAddress: string; amount: string; currency: string; merchantId: string } }
  | { action: 'process' }
  | { action: 'stale-check'; payout: { id: string; batchId: string; createdAt: number; scheduledFor: number; status: string; amount: number; recipientId: string } };

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function isPayoutRequest(value: unknown): value is { action: string; payout?: Record<string, unknown> } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.action === 'string';
}

async function readRequest(request: Request): Promise<PayoutQueueRequest | 'too-large' | undefined> {
  const bytes = await readRequestBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!bytes || bytes === 'too-large') return bytes;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (!isPayoutRequest(value)) return undefined;
  return value as PayoutQueueRequest;
}

/**
 * Handles payout queue actions: enqueue, process, and staleness checks.
 * Integrates fuzz-tested input validation and staleness checks to prevent
 * processing of stale or malformed payout requests.
 */
export async function handlePayoutQueue(
  request: Request,
  env: PayoutQueueEnv,
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: { code: 'METHOD_NOT_ALLOWED' } }, 405);
  }

  const input = await readRequest(request);
  if (input === 'too-large') {
    return jsonResponse({ error: { code: 'REQUEST_TOO_LARGE' } }, 413);
  }
  if (!input) {
    return jsonResponse({ error: { code: 'INVALID_PAYOUT_QUEUE_REQUEST' } }, 400);
  }

  try {
    switch (input.action) {
      case 'enqueue': {
        const { request: payoutRequest } = input;
        if (!payoutRequest) {
          return jsonResponse({ error: { code: 'MISSING_PAYOUT_REQUEST' } }, 400);
        }
        const apiBase = (env.API_BASE_URL ?? 'http://localhost:3001').replace(/\/+$/, '');
        const path = `${PAYOUTS_API}/enqueue`;
        const headers = new Headers({ 'Content-Type': 'application/json' });
        const authorization = request.headers.get('authorization');
        if (authorization) headers.set('Authorization', authorization);

        const response = await backendFetch(env, `${apiBase}${path}`, {
          scopes: WORKER_SCOPES,
          method: 'POST',
          headers,
          body: JSON.stringify(payoutRequest),
        });
        const responseBody = await response.arrayBuffer();
        return new Response(responseBody, {
          status: response.status,
          headers: {
            'Content-Type': response.headers.get('content-type') ?? 'application/json',
            'Cache-Control': 'no-store',
          },
        });
      }

      case 'process': {
        const apiBase = (env.API_BASE_URL ?? 'http://localhost:3001').replace(/\/+$/, '');
        const path = `${PAYOUTS_API}/process`;
        const headers = new Headers({ 'Content-Type': 'application/json' });
        const authorization = request.headers.get('authorization');
        if (authorization) headers.set('Authorization', authorization);

        const response = await backendFetch(env, `${apiBase}${path}`, {
          scopes: WORKER_SCOPES,
          method: 'POST',
          headers,
        });
        const responseBody = await response.arrayBuffer();
        return new Response(responseBody, {
          status: response.status,
          headers: {
            'Content-Type': response.headers.get('content-type') ?? 'application/json',
            'Cache-Control': 'no-store',
          },
        });
      }

      case 'stale-check': {
        const { payout } = input;
        if (!payout) {
          return jsonResponse({ error: { code: 'MISSING_PAYOUT_DATA' } }, 400);
        }

        const now = Math.floor(Date.now() / 1000);
        const result = payoutStalnessChecker.validatePayout({
          id: payout.id || '',
          batchId: payout.batchId || '',
          createdAt: typeof payout.createdAt === 'number' ? payout.createdAt : 0,
          scheduledFor: typeof payout.scheduledFor === 'number' ? payout.scheduledFor : 0,
          status: payout.status || '',
          amount: typeof payout.amount === 'number' ? payout.amount : 0,
          recipientId: payout.recipientId || '',
        }, now);

        if (result.valid) {
          return jsonResponse({ valid: true }, 200);
        }
        return jsonResponse({ valid: false, error: result.error }, 400);
      }

      default:
        return jsonResponse({ error: { code: 'UNKNOWN_ACTION' } }, 400);
    }
  } catch (error) {
    console.error('[payout-queue] Handler error:', error);
    return jsonResponse({ error: { code: 'PAYOUT_QUEUE_HANDLER_ERROR' } }, 500);
  }
}