import { backendFetch, type ServiceAuthEnv } from '../../serviceAuth';
import { readRequestBodyWithinLimit } from '../../requestBody';

const MAX_BODY_BYTES = 16 * 1024;
const REFUNDS_API = '/api/v1/refunds-automated';
const WORKER_SCOPES = ['edge:proxy'];

export interface RefundWorkflowEnv extends ServiceAuthEnv {
  API_BASE_URL?: string;
}

type RefundWorkflowRequest =
  | { action: 'evaluate'; evaluation: Record<string, unknown> }
  | { action: 'process'; refundId: string };

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readRequest(request: Request): Promise<RefundWorkflowRequest | 'too-large' | undefined> {
  const bytes = await readRequestBodyWithinLimit(request, MAX_BODY_BYTES);
  if (!bytes || bytes === 'too-large') return bytes;
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  if (value.action === 'evaluate' && isRecord(value.evaluation)) {
    return { action: 'evaluate', evaluation: value.evaluation };
  }
  if (
    value.action === 'process' &&
    typeof value.refundId === 'string' &&
    value.refundId.length > 0 &&
    value.refundId.length <= 128
  ) {
    return { action: 'process', refundId: value.refundId };
  }
  return undefined;
}

/**
 * Runs one authenticated refund action through the backend's existing policy
 * and approval workflow. User credentials are forwarded; the service token
 * only identifies the edge worker.
 */
export async function handleRefundWorkflow(
  request: Request,
  env: RefundWorkflowEnv,
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: { code: 'METHOD_NOT_ALLOWED' } }, 405);
  }

  const input = await readRequest(request);
  if (input === 'too-large') {
    return jsonResponse({ error: { code: 'REQUEST_TOO_LARGE' } }, 413);
  }
  if (!input) {
    return jsonResponse({ error: { code: 'INVALID_REFUND_WORKFLOW_REQUEST' } }, 400);
  }

  const apiBase = (env.API_BASE_URL ?? 'http://localhost:3001').replace(/\/+$/, '');
  const path = input.action === 'evaluate'
    ? `${REFUNDS_API}/evaluate`
    : `${REFUNDS_API}/${encodeURIComponent(input.refundId)}/process`;
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const authorization = request.headers.get('authorization');
  if (authorization) headers.set('Authorization', authorization);

  try {
    const response = await backendFetch(env, `${apiBase}${path}`, {
      scopes: WORKER_SCOPES,
      method: 'POST',
      headers,
      body: JSON.stringify(input.action === 'evaluate' ? input.evaluation : {}),
    });
    const responseBody = await response.arrayBuffer();
    return new Response(responseBody, {
      status: response.status,
      headers: {
        'Content-Type': response.headers.get('content-type') ?? 'application/json',
        'Cache-Control': 'no-store',
      },
    });
  } catch {
    return jsonResponse({ error: { code: 'REFUND_WORKFLOW_UNAVAILABLE' } }, 502);
  }
}
