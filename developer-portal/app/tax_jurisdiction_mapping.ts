/**
 * Tax jurisdiction mapping endpoints with idempotent delivery (#1752).
 *
 *   publish  { tenantId, source }        admin + step-up, Idempotency-Key header
 *   resolve  { tenantId, jurisdiction }  operator session
 *
 * Publishing changes how a tenant's payments are taxed, so it needs the same
 * fresh WebAuthn step-up as the rest of the admin area. The plan is parsed
 * with `packages/plan-dsl/tax_jurisdiction_mapping` and delivered to every
 * target in `TAX_MAPPING_DELIVERY_TARGETS` with a per-(tenant, plan, target)
 * idempotency key, so each target receives each plan once.
 *
 * The publish request itself is idempotent too: the same `Idempotency-Key`
 * with the same body replays the first response (and a concurrent duplicate
 * waits for it) instead of publishing and delivering again; the same key with
 * a different body is refused. Tenants come from `TAX_MAPPING_TENANTS`; with
 * nothing configured every tenant is unknown and the portal fails closed.
 */
import { jsonResponse, requestCorrelation, requireAdminApi, requireOperator, type AdminGuardDeps } from '@/app/admin/guard';
import { getPortalRuntime } from '@/app/admin/runtime';
import {
  InMemoryTaxMappingDeliveryLedger,
  TAX_MAPPING_HTTP_STATUS,
  TaxMappingDeliverer,
  TaxMappingError,
  createFetchTaxMappingSender,
  createTaxMappingDeliveryEvents,
  parseTaxMappingPlan,
  parseTaxMappingTargets,
  resolveTaxMapping,
  taxMappingPlanDigest,
  type TaxMappingDeliveryEvents,
  type TaxMappingDeliveryTarget,
  type TaxMappingPlan,
} from '../../packages/plan-dsl/tax_jurisdiction_mapping';

export const MAX_TAX_PUBLISH_REQUEST_BYTES = 20 * 1024;
export const MAX_TAX_RESOLVE_REQUEST_BYTES = 1024;
export const TAX_PUBLISH_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,128}$/;
const TENANT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

interface PublishedTaxPlan {
  plan: TaxMappingPlan;
  digest: string;
  publishedBy: string;
  publishedAt: string;
}

interface StoredResponse {
  status: number;
  body: unknown;
}

interface PublishRecord {
  bodyDigest: string;
  expiresAt: number;
  response: Promise<StoredResponse>;
}

export interface TaxMappingState {
  tenants: ReadonlySet<string>;
  targets: readonly TaxMappingDeliveryTarget[];
  plans: Map<string, PublishedTaxPlan>;
  deliverer: TaxMappingDeliverer;
  events: TaxMappingDeliveryEvents;
  publishRequests: Map<string, PublishRecord>;
}

export type TaxMappingDeps = AdminGuardDeps & { tax: TaxMappingState };

export function readTaxMappingTenants(value: string | undefined): Set<string> {
  const tenants = new Set<string>();
  for (const raw of (value ?? '').split(',')) {
    const tenant = raw.trim();
    if (!tenant) continue;
    if (!TENANT.test(tenant)) throw new TaxMappingError('INVALID_TENANT', `tenant "${tenant.slice(0, 64)}" is invalid`);
    tenants.add(tenant);
  }
  return tenants;
}

export function createTaxMappingState(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<Pick<TaxMappingState, 'deliverer' | 'events'>> = {},
): TaxMappingState {
  const events = overrides.events ?? createTaxMappingDeliveryEvents();
  return {
    tenants: readTaxMappingTenants(env.TAX_MAPPING_TENANTS),
    targets: parseTaxMappingTargets(env.TAX_MAPPING_DELIVERY_TARGETS),
    plans: new Map(),
    deliverer:
      overrides.deliverer ??
      new TaxMappingDeliverer({ send: createFetchTaxMappingSender(), ledger: new InMemoryTaxMappingDeliveryLedger(), events }),
    events,
    publishRequests: new Map(),
  };
}

let cached: TaxMappingState | null = null;

/** Process-wide state, like the portal's step-up sessions. */
export function getTaxMappingDeps(): TaxMappingDeps {
  cached ??= createTaxMappingState();
  return { ...getPortalRuntime(), tax: cached };
}

async function readJson(request: Request, maxBytes: number): Promise<{ value: Record<string, unknown>; text: string } | 'too-large' | null> {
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
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? { value: value as Record<string, unknown>, text } : null;
  } catch {
    return null;
  }
}

function invalidBody(body: 'too-large' | null): Response {
  return body === 'too-large'
    ? jsonResponse(413, { error: 'BODY_TOO_LARGE', message: 'Request body is too large' })
    : jsonResponse(400, { error: 'INVALID_INPUT', message: 'Expected a JSON object' });
}

function errorBody(error: unknown): StoredResponse {
  if (error instanceof TaxMappingError) {
    return {
      status: TAX_MAPPING_HTTP_STATUS[error.code],
      body: { error: error.code, message: error.message, ...(error.line !== undefined ? { line: error.line } : {}) },
    };
  }
  return { status: 500, body: { error: 'INTERNAL_ERROR', message: 'Tax mapping failed' } };
}

function knownTenant(state: TaxMappingState, tenantId: unknown): string {
  if (typeof tenantId !== 'string' || !state.tenants.has(tenantId)) throw new TaxMappingError('INVALID_TENANT', 'unknown tenant');
  return tenantId;
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function pruneRequests(state: TaxMappingState, now: number): void {
  for (const [key, record] of state.publishRequests) {
    if (record.expiresAt <= now) state.publishRequests.delete(key);
  }
}

async function publish(state: TaxMappingState, body: Record<string, unknown>, operatorId: string, now: number): Promise<StoredResponse> {
  try {
    const tenantId = knownTenant(state, body.tenantId);
    const plan = parseTaxMappingPlan(tenantId, body.source);
    const digest = await taxMappingPlanDigest(plan);
    const previous = state.plans.get(tenantId);
    const changed = previous?.digest !== digest;
    if (changed) {
      state.plans.set(tenantId, { plan, digest, publishedBy: operatorId, publishedAt: new Date(now).toISOString() });
    }
    const current = state.plans.get(tenantId)!;
    const deliveries = await state.deliverer.deliver(
      {
        tenantId,
        planDigest: digest,
        publishedBy: current.publishedBy,
        mappings: {
          mappings: plan.mappings.map((mapping) => ({
            jurisdiction: mapping.jurisdiction,
            taxType: mapping.taxType,
            rateBps: mapping.rateBps,
            reverseCharge: mapping.reverseCharge,
            code: mapping.code,
          })),
          defaultTreatment: plan.defaultTreatment,
        },
      },
      state.targets,
    );
    state.events.emit({
      name: 'tax_mapping.published',
      tenantId,
      planDigest: digest,
      changed,
      operatorId,
      delivered: deliveries.filter((d) => d.status !== 'failed').length,
      failed: deliveries.filter((d) => d.status === 'failed').length,
    });
    const allDelivered = deliveries.every((delivery) => delivery.status !== 'failed');
    return {
      // A partial delivery is a 502 so the caller retries; delivered targets are skipped on retry.
      status: allDelivered ? 200 : 502,
      body: {
        data: {
          tenantId,
          planDigest: digest,
          changed,
          mappings: plan.mappings.length,
          hasDefault: plan.defaultTreatment !== null,
          publishedBy: current.publishedBy,
          deliveries,
        },
        ...(allDelivered ? {} : { error: 'DELIVERY_INCOMPLETE', message: 'Some targets did not receive the plan; retry the request' }),
      },
    };
  } catch (error) {
    const response = errorBody(error);
    state.events.emit({
      name: 'tax_mapping.publish_rejected',
      operatorId,
      reason: error instanceof TaxMappingError ? error.code : 'INTERNAL_ERROR',
    });
    return response;
  }
}

export async function handlePublishTaxMapping(request: Request, deps: TaxMappingDeps): Promise<Response> {
  const gate = await requireAdminApi(request, deps);
  if (!gate.ok) return gate.response;
  const correlation = requestCorrelation(request.headers);

  const key = request.headers.get('idempotency-key');
  if (!key || !IDEMPOTENCY_KEY.test(key)) {
    return jsonResponse(400, {
      error: 'IDEMPOTENCY_KEY_REQUIRED',
      message: 'Idempotency-Key header must be 16-128 characters of A-Z, a-z, 0-9, _ or -',
    });
  }
  const body = await readJson(request, MAX_TAX_PUBLISH_REQUEST_BYTES);
  if (body === 'too-large' || body === null) return invalidBody(body);

  const now = (deps.clock ?? { now: () => Date.now() }).now();
  const state = deps.tax;
  pruneRequests(state, now);
  const scopedKey = `${gate.operatorId}:${key}`;
  const bodyDigest = await sha256Hex(JSON.stringify([body.value.tenantId ?? null, body.value.source ?? null]));
  const existing = state.publishRequests.get(scopedKey);
  if (existing) {
    if (existing.bodyDigest !== bodyDigest) {
      state.events.emit({ name: 'tax_mapping.publish_rejected', operatorId: gate.operatorId, reason: 'IDEMPOTENCY_KEY_REUSED', ...correlation });
      return jsonResponse(409, { error: 'IDEMPOTENCY_KEY_REUSED', message: 'Idempotency-Key was already used for a different publish' });
    }
    const replay = await existing.response;
    state.events.emit({ name: 'tax_mapping.publish_replayed', operatorId: gate.operatorId, ...correlation });
    const response = jsonResponse(replay.status, replay.body);
    response.headers.set('idempotent-replayed', 'true');
    return response;
  }

  const pending = publish(state, body.value, gate.operatorId, now);
  const record: PublishRecord = { bodyDigest, expiresAt: now + TAX_PUBLISH_IDEMPOTENCY_TTL_MS, response: pending };
  state.publishRequests.set(scopedKey, record);
  const result = await pending;
  // Only a finished, fully delivered publish (or a definitive refusal) is replayable;
  // a partial delivery or internal error lets the caller retry with the same key.
  if (result.status >= 500) state.publishRequests.delete(scopedKey);
  return jsonResponse(result.status, result.body);
}

export async function handleResolveTaxMapping(request: Request, deps: TaxMappingDeps): Promise<Response> {
  const gate = await requireOperator(request, deps);
  if (!gate.ok) return gate.response;
  const body = await readJson(request, MAX_TAX_RESOLVE_REQUEST_BYTES);
  if (body === 'too-large' || body === null) return invalidBody(body);
  try {
    const tenantId = knownTenant(deps.tax, body.value.tenantId);
    const published = deps.tax.plans.get(tenantId);
    if (!published) return jsonResponse(404, { error: 'PLAN_NOT_FOUND', message: 'No tax mapping plan is published for this tenant' });
    const resolution = resolveTaxMapping(published.plan, body.value.jurisdiction);
    deps.tax.events.emit({ name: 'tax_mapping.resolved', tenantId, source: resolution.source, operatorId: gate.operatorId });
    return jsonResponse(200, { data: { ...resolution, planDigest: published.digest } });
  } catch (error) {
    const { status, body: payload } = errorBody(error);
    return jsonResponse(status, payload);
  }
}
