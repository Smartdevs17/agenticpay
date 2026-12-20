/**
 * Organization policy snapshot with structured telemetry (#1744).
 *
 * Captures point-in-time snapshots of organization policies with structured
 * logging, metrics, and distributed tracing. Each snapshot is immutable and
 * tagged for audit and compliance purposes.
 */

import { jsonResponse, requireAdminApi, type AdminGuardDeps } from '@/app/admin/guard';

export interface OrgPolicy {
  policyId: string;
  orgId: string;
  policyType: 'access' | 'approval' | 'limits' | 'compliance';
  rules: Record<string, unknown>;
  version: number;
  effectiveFrom: string;
  effectiveUntil: string | null;
}

export interface OrgPolicySnapshot {
  snapshotId: string;
  orgId: string;
  policies: OrgPolicy[];
  capturedAt: string;
  capturedBy: string;
  reason: 'manual' | 'scheduled' | 'audit' | 'compliance';
  metadata: {
    totalPolicies: number;
    policyTypes: string[];
    version: string;
  };
}

export interface TelemetryEvent {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  context: Record<string, unknown>;
  traceId?: string;
  spanId?: string;
}

export class OrgPolicySnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrgPolicySnapshotError';
  }
}

export interface OrgPolicySnapshotState {
  snapshots: Map<string, OrgPolicySnapshot>;
  telemetry: TelemetryEvent[];
  metrics: Map<string, number>;
}

export type OrgPolicySnapshotDeps = AdminGuardDeps & { orgPolicy: OrgPolicySnapshotState };

let cached: OrgPolicySnapshotState | null = null;

export function getOrgPolicySnapshotDeps(deps: AdminGuardDeps): OrgPolicySnapshotDeps {
  cached ??= { snapshots: new Map(), telemetry: [], metrics: new Map() };
  return { ...deps, orgPolicy: cached };
}

function generateSnapshotId(orgId: string, timestamp: number): string {
  return `snapshot-${orgId}-${timestamp}-${Math.random().toString(36).substr(2, 9)}`;
}

function emitTelemetry(
  state: OrgPolicySnapshotState,
  level: 'info' | 'warn' | 'error',
  message: string,
  context: Record<string, unknown>,
  traceId?: string,
  spanId?: string
): void {
  const event: TelemetryEvent = {
    timestamp: new Date().toISOString(),
    level,
    message,
    context,
    traceId,
    spanId,
  };
  state.telemetry.push(event);
  
  // Keep only last 1000 events
  if (state.telemetry.length > 1000) {
    state.telemetry.shift();
  }

  // Update metrics
  const metricKey = `telemetry.${level}`;
  state.metrics.set(metricKey, (state.metrics.get(metricKey) ?? 0) + 1);
  
  // Log to console (in production, send to observability platform)
  console.log(JSON.stringify(event));
}

function recordMetric(state: OrgPolicySnapshotState, name: string, value: number): void {
  state.metrics.set(name, value);
}

export async function handleCreatePolicySnapshot(
  request: Request,
  deps: OrgPolicySnapshotDeps
): Promise<Response> {
  const gate = await requireAdminApi(request, deps);
  if (!gate.ok) return gate.response;

  const traceId = request.headers.get('x-trace-id') ?? crypto.randomUUID();
  const spanId = crypto.randomUUID();

  try {
    const body = await request.json();
    const { orgId, reason = 'manual', policies } = body;

    if (!orgId || typeof orgId !== 'string') {
      throw new OrgPolicySnapshotError('orgId is required');
    }
    if (!Array.isArray(policies) || policies.length === 0) {
      throw new OrgPolicySnapshotError('policies must be a non-empty array');
    }

    const now = (deps.clock ?? { now: () => Date.now() }).now();
    const snapshotId = generateSnapshotId(orgId, now);
    const capturedAt = new Date(now).toISOString();

    const snapshot: OrgPolicySnapshot = {
      snapshotId,
      orgId,
      policies: policies.map((p: any) => ({
        policyId: p.policyId,
        orgId,
        policyType: p.policyType,
        rules: p.rules ?? {},
        version: p.version ?? 1,
        effectiveFrom: p.effectiveFrom ?? capturedAt,
        effectiveUntil: p.effectiveUntil ?? null,
      })),
      capturedAt,
      capturedBy: gate.operatorId,
      reason,
      metadata: {
        totalPolicies: policies.length,
        policyTypes: [...new Set(policies.map((p: any) => p.policyType))],
        version: '1.0',
      },
    };

    deps.orgPolicy.snapshots.set(snapshotId, snapshot);

    // Emit structured telemetry
    emitTelemetry(
      deps.orgPolicy,
      'info',
      'Organization policy snapshot created',
      {
        snapshotId,
        orgId,
        policiesCount: policies.length,
        reason,
        capturedBy: gate.operatorId,
      },
      traceId,
      spanId
    );

    // Record metrics
    recordMetric(deps.orgPolicy, 'snapshots.created', (deps.orgPolicy.metrics.get('snapshots.created') ?? 0) + 1);
    recordMetric(deps.orgPolicy, `snapshots.reason.${reason}`, (deps.orgPolicy.metrics.get(`snapshots.reason.${reason}`) ?? 0) + 1);

    return jsonResponse(201, {
      data: snapshot,
      meta: { traceId, spanId },
    });
  } catch (error) {
    emitTelemetry(
      deps.orgPolicy,
      'error',
      'Failed to create policy snapshot',
      {
        error: error instanceof Error ? error.message : String(error),
        operatorId: gate.operatorId,
      },
      traceId,
      spanId
    );

    if (error instanceof OrgPolicySnapshotError) {
      return jsonResponse(400, { error: 'INVALID_INPUT', message: error.message });
    }
    return jsonResponse(500, { error: 'INTERNAL_ERROR', message: 'Failed to create snapshot' });
  }
}

export async function handleGetPolicySnapshot(
  request: Request,
  params: { snapshotId: string },
  deps: OrgPolicySnapshotDeps
): Promise<Response> {
  const gate = await requireAdminApi(request, deps);
  if (!gate.ok) return gate.response;

  const snapshot = deps.orgPolicy.snapshots.get(params.snapshotId);
  
  if (!snapshot) {
    return jsonResponse(404, { error: 'SNAPSHOT_NOT_FOUND', message: 'Policy snapshot not found' });
  }

  return jsonResponse(200, { data: snapshot });
}

export async function handleGetTelemetry(
  request: Request,
  deps: OrgPolicySnapshotDeps
): Promise<Response> {
  const gate = await requireAdminApi(request, deps);
  if (!gate.ok) return gate.response;

  const url = new URL(request.url);
  const level = url.searchParams.get('level');
  const limit = Math.min(parseInt(url.searchParams.get('limit') ?? '100'), 1000);

  let events = deps.orgPolicy.telemetry;
  if (level) {
    events = events.filter((e) => e.level === level);
  }

  return jsonResponse(200, {
    data: events.slice(-limit),
    meta: {
      total: events.length,
      returned: Math.min(events.length, limit),
    },
  });
}

export async function handleGetMetrics(
  request: Request,
  deps: OrgPolicySnapshotDeps
): Promise<Response> {
  const gate = await requireAdminApi(request, deps);
  if (!gate.ok) return gate.response;

  const metrics = Object.fromEntries(deps.orgPolicy.metrics);

  return jsonResponse(200, { data: metrics });
}
