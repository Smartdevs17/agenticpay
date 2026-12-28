/**
 * AML screening result portal endpoints with per-region routing (#1723).
 *
 *   POST /aml_screening_result/screen   operator session + Idempotency-Key header
 *   GET  /aml_screening_result          operator session (query by screeningId or list by tenant)
 *   PUT  /aml_screening_result/routes   admin + WebAuthn step-up (update per-region routing table)
 *
 * Tenants are loaded from `AML_SCREENING_TENANTS`; with nothing configured
 * every tenant is rejected (fail-closed).
 */
import {
  jsonResponse,
  requestCorrelation,
  requireAdminApi,
  requireOperator,
  type AdminGuardDeps,
} from '@/app/admin/guard';
import { getPortalRuntime } from '@/app/admin/runtime';
import {
  AML_SCREENING_HTTP_STATUS,
  AmlScreeningError,
  AmlScreeningRouter,
  createAmlScreeningObservability,
  isSupportedRegion,
  type AmlDecision,
  type AmlScreeningObservability,
  type RegionCode,
  type RegionRouteConfig,
} from '../../backend/src/events/AML_screening_result/index';

export const MAX_AML_SCREENING_REQUEST_BYTES = 16 * 1024;
export const MAX_AML_ROUTE_UPDATE_BYTES = 16 * 1024;
const TENANT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const IDEMPOTENCY_HEADER_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export interface AmlScreeningPortalState {
  tenants: ReadonlySet<string>;
  router: AmlScreeningRouter;
  observability: AmlScreeningObservability;
}

export type AmlScreeningPortalDeps = AdminGuardDeps & {
  aml: AmlScreeningPortalState;
};

export function readAmlScreeningTenants(value: string | undefined): Set<string> {
  const tenants = new Set<string>();
  for (const raw of (value ?? '').split(',')) {
    const tenant = raw.trim();
    if (!tenant) continue;
    if (!TENANT_PATTERN.test(tenant)) {
      throw new AmlScreeningError('INVALID_INPUT', `tenant "${tenant.slice(0, 64)}" is invalid`);
    }
    tenants.add(tenant);
  }
  return tenants;
}

export function createAmlScreeningPortalState(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<Pick<AmlScreeningPortalState, 'router' | 'observability'>> = {},
): AmlScreeningPortalState {
  const observability = overrides.observability ?? createAmlScreeningObservability();
  const router = overrides.router ?? new AmlScreeningRouter({ observability });
  return {
    tenants: readAmlScreeningTenants(env.AML_SCREENING_TENANTS),
    router,
    observability: router.getObservability(),
  };
}

let cachedState: AmlScreeningPortalState | null = null;

export function getAmlScreeningDeps(): AmlScreeningPortalDeps {
  cachedState ??= createAmlScreeningPortalState();
  return { ...getPortalRuntime(), aml: cachedState };
}

async function readJsonObject(
  request: Request,
  maxBytes: number,
): Promise<Record<string, unknown> | 'too-large' | null> {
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
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function invalidBodyResponse(body: 'too-large' | null): Response {
  return body === 'too-large'
    ? jsonResponse(413, { error: 'BODY_TOO_LARGE', message: 'Request body is too large' })
    : jsonResponse(400, { error: 'INVALID_INPUT', message: 'Expected a JSON object' });
}

function mapErrorResponse(error: unknown): Response {
  if (error instanceof AmlScreeningError) {
    return jsonResponse(AML_SCREENING_HTTP_STATUS[error.code], {
      error: error.code,
      message: error.message,
    });
  }
  return jsonResponse(500, {
    error: 'INTERNAL_ERROR',
    message: 'AML screening request failed',
  });
}

function requireKnownTenant(state: AmlScreeningPortalState, tenantId: unknown): string {
  if (typeof tenantId !== 'string' || !state.tenants.has(tenantId)) {
    throw new AmlScreeningError('TENANT_MISMATCH', 'unknown or unauthorized tenant');
  }
  return tenantId;
}

export async function handleSubmitAmlScreening(
  request: Request,
  deps: AmlScreeningPortalDeps,
): Promise<Response> {
  const gate = await requireOperator(request, deps);
  if (!gate.ok) return gate.response;
  const correlation = requestCorrelation(request.headers);

  const idempotencyKey = request.headers.get('idempotency-key');
  if (!idempotencyKey || !IDEMPOTENCY_HEADER_PATTERN.test(idempotencyKey)) {
    return jsonResponse(400, {
      error: 'IDEMPOTENCY_KEY_REQUIRED',
      message: 'Idempotency-Key header must be 8-128 characters of A-Z, a-z, 0-9, _ or -',
    });
  }

  const body = await readJsonObject(request, MAX_AML_SCREENING_REQUEST_BYTES);
  if (body === 'too-large' || body === null) return invalidBodyResponse(body);

  try {
    const tenantId = requireKnownTenant(deps.aml, body.tenantId);
    const result = await deps.aml.router.screenAndRecord(
      {
        tenantId,
        subjectId: body.subjectId as string,
        idempotencyKey,
        countryCode: body.countryCode as string,
        ...(body.region !== undefined ? { region: body.region as RegionCode } : {}),
        ...(body.amountMinor !== undefined ? { amountMinor: body.amountMinor as number } : {}),
        ...(body.currency !== undefined ? { currency: body.currency as string } : {}),
      },
      correlation,
    );
    const response = jsonResponse(200, {
      data: result.event,
      meta: { replayed: result.replayed },
    });
    if (result.replayed) response.headers.set('idempotent-replayed', 'true');
    return response;
  } catch (error) {
    return mapErrorResponse(error);
  }
}

export async function handleGetAmlScreeningResult(
  request: Request,
  deps: AmlScreeningPortalDeps,
): Promise<Response> {
  const gate = await requireOperator(request, deps);
  if (!gate.ok) return gate.response;

  const url = new URL(request.url);
  const tenantIdParam = url.searchParams.get('tenantId');
  const screeningId = url.searchParams.get('screeningId');
  const regionParam = url.searchParams.get('region');
  const decisionParam = url.searchParams.get('decision');

  try {
    const tenantId = requireKnownTenant(deps.aml, tenantIdParam);
    if (screeningId) {
      const event = await deps.aml.router.getScreeningResult(tenantId, screeningId);
      return jsonResponse(200, { data: event });
    }

    let region: RegionCode | undefined;
    if (regionParam) {
      if (!isSupportedRegion(regionParam)) {
        throw new AmlScreeningError('UNSUPPORTED_REGION', `region "${regionParam}" is not supported`);
      }
      region = regionParam;
    }

    let decision: AmlDecision | undefined;
    if (decisionParam) {
      if (decisionParam !== 'clear' && decisionParam !== 'manual_review' && decisionParam !== 'blocked') {
        throw new AmlScreeningError('INVALID_INPUT', `invalid decision filter "${decisionParam}"`);
      }
      decision = decisionParam;
    }

    const items = await deps.aml.router.listTenantScreenings(tenantId, { region, decision });
    return jsonResponse(200, {
      data: items,
      metrics: deps.aml.observability.getMetrics(),
      routes: deps.aml.router.listRoutes(),
    });
  } catch (error) {
    return mapErrorResponse(error);
  }
}

export async function handleUpdateAmlRegionRoute(
  request: Request,
  deps: AmlScreeningPortalDeps,
): Promise<Response> {
  const gate = await requireAdminApi(request, deps);
  if (!gate.ok) return gate.response;
  const correlation = requestCorrelation(request.headers);

  const body = await readJsonObject(request, MAX_AML_ROUTE_UPDATE_BYTES);
  if (body === 'too-large' || body === null) return invalidBodyResponse(body);

  try {
    const config = body as unknown as RegionRouteConfig;
    deps.aml.router.setRoute(config, correlation);
    return jsonResponse(200, {
      data: deps.aml.router.getRoute(config.region),
      updatedBy: gate.operatorId,
    });
  } catch (error) {
    return mapErrorResponse(error);
  }
}
