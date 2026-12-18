/**
 * Provider routing endpoints for the developer portal (#1833).
 *
 *   POST /provider_routing/plans          { tenantId, source }       admin + step-up
 *   POST /provider_routing/abuse-reports  { tenantId, providerId, category, description, evidenceUrls? }
 *                                                                     operator session
 *   POST /provider_routing/resolve        { tenantId, payment }      operator session
 *
 * Publishing a plan changes where a tenant's money goes, so it needs the same
 * fresh WebAuthn step-up as the rest of the admin area. Filing a report only
 * needs a signed-in operator, and the reporter is always that operator: the
 * body cannot name someone else, so quorum-based quarantine cannot be faked
 * by one account. Plans and scopes come from `packages/plan-dsl`.
 */
import { jsonResponse, requireAdminApi, requireOperator, type AdminGuardDeps } from '@/app/admin/guard';
import {
  AbuseReportIntake,
  PROVIDER_ROUTING_HTTP_STATUS,
  ProviderRoutingError,
  createRoutingScope,
  parseRoutingPlan,
  resolveProviders,
  type ProviderRoutingEvents,
  type RoutingPlan,
  type RoutingScope,
} from '../../../packages/plan-dsl/provider_routing';

export const MAX_PLAN_REQUEST_BYTES = 16 * 1024;
export const MAX_REPORT_REQUEST_BYTES = 8 * 1024;
const TENANT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface ProviderRoutingState {
  scopes: ReadonlyMap<string, RoutingScope>;
  plans: Map<string, RoutingPlan>;
  intake: AbuseReportIntake;
  events: ProviderRoutingEvents;
}

export type ProviderRoutingDeps = AdminGuardDeps & { routing: ProviderRoutingState };

/**
 * Parse `PROVIDER_ROUTING_SCOPES`, e.g. `tenant-a:soroban,evm,credit;tenant-b:fiat,credit`.
 * With nothing configured every tenant is unknown, so the portal fails closed.
 */
export function readRoutingScopes(value: string | undefined): Map<string, RoutingScope> {
  const scopes = new Map<string, RoutingScope>();
  for (const entry of (value ?? '').split(';')) {
    if (!entry.trim()) continue;
    const separator = entry.indexOf(':');
    if (separator === -1) throw new ProviderRoutingError('INVALID_SCOPE', `scope "${entry.trim()}" needs tenant:providers`);
    const tenantId = entry.slice(0, separator).trim();
    const providers = entry
      .slice(separator + 1)
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    scopes.set(tenantId, createRoutingScope(tenantId, providers));
  }
  return scopes;
}

async function readJson(request: Request, maxBytes: number): Promise<Record<string, unknown> | 'too-large' | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return 'too-large';
  let text: string;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  if (new TextEncoder().encode(text).byteLength > maxBytes) return 'too-large';
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function errorResponse(error: unknown): Response {
  if (error instanceof ProviderRoutingError) {
    return jsonResponse(PROVIDER_ROUTING_HTTP_STATUS[error.code], {
      error: error.code,
      message: error.message,
      ...(error.line !== undefined ? { line: error.line } : {}),
    });
  }
  return jsonResponse(500, { error: 'INTERNAL_ERROR', message: 'Provider routing failed' });
}

function invalidBody(body: 'too-large' | null): Response {
  return body === 'too-large'
    ? jsonResponse(413, { error: 'BODY_TOO_LARGE', message: 'Request body is too large' })
    : jsonResponse(400, { error: 'INVALID_INPUT', message: 'Expected a JSON object' });
}

function tenantScope(state: ProviderRoutingState, tenantId: unknown): RoutingScope {
  const scope = typeof tenantId === 'string' && TENANT.test(tenantId) ? state.scopes.get(tenantId) : undefined;
  if (!scope) throw new ProviderRoutingError('INVALID_SCOPE', 'unknown tenant');
  return scope;
}

export async function handlePublishPlan(request: Request, deps: ProviderRoutingDeps): Promise<Response> {
  const gate = await requireAdminApi(request, deps);
  if (!gate.ok) return gate.response;
  const body = await readJson(request, MAX_PLAN_REQUEST_BYTES);
  if (body === 'too-large' || body === null) return invalidBody(body);
  try {
    const scope = tenantScope(deps.routing, body.tenantId);
    const plan = parseRoutingPlan(body.source, scope, deps.routing.events);
    deps.routing.plans.set(scope.tenantId, plan);
    return jsonResponse(200, {
      data: {
        tenantId: plan.tenantId,
        routes: plan.rules.length,
        defaultProviders: plan.defaultProviders,
        publishedBy: gate.operatorId,
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function handleAbuseReport(request: Request, deps: ProviderRoutingDeps): Promise<Response> {
  const gate = await requireOperator(request, deps);
  if (!gate.ok) return gate.response;
  const body = await readJson(request, MAX_REPORT_REQUEST_BYTES);
  if (body === 'too-large' || body === null) return invalidBody(body);
  try {
    const { tenantId, ...report } = body;
    const scope = tenantScope(deps.routing, tenantId);
    const result = deps.routing.intake.submit(report, { reporterId: gate.operatorId, tenantId: scope.tenantId });
    return jsonResponse(result.status === 'accepted' ? 202 : 200, { data: result });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function handleResolve(request: Request, deps: ProviderRoutingDeps): Promise<Response> {
  const gate = await requireOperator(request, deps);
  if (!gate.ok) return gate.response;
  const body = await readJson(request, MAX_REPORT_REQUEST_BYTES);
  if (body === 'too-large' || body === null) return invalidBody(body);
  try {
    const scope = tenantScope(deps.routing, body.tenantId);
    const plan = deps.routing.plans.get(scope.tenantId);
    if (!plan) return jsonResponse(404, { error: 'PLAN_NOT_FOUND', message: 'No routing plan is published for this tenant' });
    const payment = body.payment as Record<string, unknown> | undefined;
    const amount = payment?.amountMinor;
    if (
      typeof payment !== 'object' ||
      payment === null ||
      typeof amount !== 'string' ||
      !/^(0|[1-9][0-9]{0,18})$/.test(amount)
    ) {
      throw new ProviderRoutingError('INVALID_PAYMENT', 'payment.amountMinor must be an integer string');
    }
    const text = (key: string) => (typeof payment[key] === 'string' ? (payment[key] as string) : undefined);
    const resolution = resolveProviders(
      plan,
      {
        network: text('network') as string,
        currency: text('currency') as string,
        token: text('token'),
        merchantTier: text('merchantTier'),
        region: text('region'),
        amountMinor: BigInt(amount),
      },
      deps.routing.intake,
      deps.routing.events,
    );
    return jsonResponse(200, { data: resolution });
  } catch (error) {
    return errorResponse(error);
  }
}
