/**
 * Developer portal fiat on-ramp per-tenant policy endpoints (#1728).
 *
 *   PUT  /api/fiat-on-ramp/policies            configure tenant policy (admin + step-up)
 *   GET  /api/fiat-on-ramp/policies/:tenantId  inspect policy & remaining daily quota (operator)
 *   POST /api/fiat-on-ramp/quotes              evaluate quote against tenant policy (operator)
 *   POST /api/fiat-on-ramp/orders              commit quote with Idempotency-Key (admin)
 */
import {
  FiatOnRampError,
  FiatOnRampPolicyEngine,
  type OnRampQuoteRequest,
  type TenantOnRampPolicy,
} from '../../../packages/agent-sdk/fiat_on_ramp.js';

export interface OnRampPortalActor {
  id: string;
  role: 'operator' | 'admin';
  stepUpVerified?: boolean;
}

export interface OnRampPortalDeps {
  engine: FiatOnRampPolicyEngine;
  authenticate(request: Request): Promise<OnRampPortalActor | null>;
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

async function requireRole(
  request: Request,
  deps: OnRampPortalDeps,
  required: 'operator' | 'admin',
): Promise<{ actor: OnRampPortalActor } | { response: Response }> {
  const actor = await deps.authenticate(request);
  if (!actor) {
    return { response: json(401, { error: { code: 'UNAUTHENTICATED', message: 'sign in required' } }) };
  }
  if (required === 'admin' && (actor.role !== 'admin' || actor.stepUpVerified === false)) {
    return {
      response: json(403, {
        error: { code: 'FORBIDDEN', message: 'admin role with step-up verification required' },
      }),
    };
  }
  return { actor };
}

export async function upsertTenantOnRampPolicy(
  request: Request,
  deps: OnRampPortalDeps,
): Promise<Response> {
  const auth = await requireRole(request, deps, 'admin');
  if ('response' in auth) return auth.response;

  let body: TenantOnRampPolicy;
  try {
    body = (await request.json()) as TenantOnRampPolicy;
  } catch {
    return json(400, { error: { code: 'INVALID_JSON', message: 'malformed JSON body' } });
  }

  try {
    const policy = deps.engine.setTenantPolicy(body);
    return json(200, { updatedBy: auth.actor.id, policy });
  } catch (error) {
    if (error instanceof FiatOnRampError) {
      return json(error.status, { error: { code: error.code, message: error.message, ...error.details } });
    }
    throw error;
  }
}

export async function getTenantOnRampPolicy(
  request: Request,
  tenantId: string,
  deps: OnRampPortalDeps,
): Promise<Response> {
  const auth = await requireRole(request, deps, 'operator');
  if ('response' in auth) return auth.response;

  const policy = deps.engine.getTenantPolicy(tenantId);
  if (!policy) {
    return json(404, { error: { code: 'TENANT_POLICY_MISSING', message: `no policy found for ${tenantId}` } });
  }
  const dailyVolumeUsedMinor = deps.engine.getDailyVolumeUsed(tenantId);
  return json(200, {
    policy,
    dailyVolumeUsedMinor,
    dailyVolumeRemainingMinor: Math.max(0, policy.dailyLimitMinor - dailyVolumeUsedMinor),
  });
}

export async function createOnRampQuote(
  request: Request,
  deps: OnRampPortalDeps,
): Promise<Response> {
  const auth = await requireRole(request, deps, 'operator');
  if ('response' in auth) return auth.response;

  let body: OnRampQuoteRequest;
  try {
    body = (await request.json()) as OnRampQuoteRequest;
  } catch {
    return json(400, { error: { code: 'INVALID_JSON', message: 'malformed JSON body' } });
  }

  try {
    const correlationId = request.headers.get('x-trace-id') ?? request.headers.get('x-request-id') ?? undefined;
    const quote = deps.engine.createQuote({ ...body, ...(correlationId ? { correlationId } : {}) });
    return json(200, { quote });
  } catch (error) {
    if (error instanceof FiatOnRampError) {
      return json(error.status, { error: { code: error.code, message: error.message, ...error.details } });
    }
    throw error;
  }
}

export async function executeOnRampOrder(
  request: Request,
  deps: OnRampPortalDeps,
): Promise<Response> {
  const auth = await requireRole(request, deps, 'admin');
  if ('response' in auth) return auth.response;

  const idempotencyKey = request.headers.get('idempotency-key')?.trim() ?? '';
  if (!idempotencyKey) {
    return json(400, { error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'Idempotency-Key header is required' } });
  }

  let body: { tenantId?: string; quoteId?: string };
  try {
    body = (await request.json()) as { tenantId?: string; quoteId?: string };
  } catch {
    return json(400, { error: { code: 'INVALID_JSON', message: 'malformed JSON body' } });
  }

  try {
    const correlationId = request.headers.get('x-trace-id') ?? request.headers.get('x-request-id') ?? undefined;
    const order = deps.engine.commitOrder(
      String(body.tenantId ?? ''),
      String(body.quoteId ?? ''),
      idempotencyKey,
      correlationId,
    );
    return json(200, { order });
  } catch (error) {
    if (error instanceof FiatOnRampError) {
      return json(error.status, { error: { code: error.code, message: error.message, ...error.details } });
    }
    throw error;
  }
}
