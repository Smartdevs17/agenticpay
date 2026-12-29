/**
 * Backend self-serve policy evaluation service (#1719).
 *
 * Provides tenant-scoped policy management, idempotent policy evaluation,
 * escrow release preflight evaluation, and draft policy impact simulation
 * for self-serve developer and merchant flows.
 *
 * Reuses `packages/agent-sdk/policy_evaluation` and
 * `contracts/escrow/policy_evaluation` so decision semantics remain identical
 * across SDK, backend API, and escrow release layers.
 */

import {
  PolicyEvaluationError,
  evaluatePolicy,
  validatePolicy,
  type PolicyDecision,
  type PolicyDocument,
  type PolicyHistoryEntry,
  type PolicyIntent,
  type PolicyViolation,
} from '../../../packages/agent-sdk/policy_evaluation/index';
import {
  SelfServePolicyEvaluationError,
  buildRemediationHints,
  buildSelfServeTierPolicy,
  createSelfServeEscrowTelemetry,
  evaluateSelfServeEscrowFlow,
  type EscrowRecord,
  type RemediationHint,
  type SelfServeEscrowDecision,
  type SelfServeEscrowTelemetry,
  type SelfServeTier,
} from '../../../contracts/escrow/policy_evaluation/index';

export type SelfServeBackendErrorCode =
  | 'INVALID_TENANT_ID'
  | 'INVALID_POLICY'
  | 'VERSION_CONFLICT'
  | 'POLICY_NOT_FOUND'
  | 'INVALID_INTENT'
  | 'INVALID_ESCROW';

export class SelfServePolicyBackendError extends Error {
  readonly code: SelfServeBackendErrorCode;

  constructor(code: SelfServeBackendErrorCode, message: string) {
    super(message);
    this.name = 'SelfServePolicyBackendError';
    this.code = code;
  }
}

export interface StoredTenantPolicy {
  tenantId: string;
  tier: SelfServeTier;
  policy: PolicyDocument;
  updatedAtSeconds: number;
  updatedBy: string;
}

export interface PolicyStore {
  get(tenantId: string): StoredTenantPolicy | undefined;
  set(record: StoredTenantPolicy): void;
  delete(tenantId: string): boolean;
  list(): StoredTenantPolicy[];
}

export class InMemoryPolicyStore implements PolicyStore {
  private readonly records = new Map<string, StoredTenantPolicy>();

  get(tenantId: string): StoredTenantPolicy | undefined {
    const rec = this.records.get(tenantId);
    return rec ? cloneStoredPolicy(rec) : undefined;
  }

  set(record: StoredTenantPolicy): void {
    this.records.set(record.tenantId, cloneStoredPolicy(record));
  }

  delete(tenantId: string): boolean {
    return this.records.delete(tenantId);
  }

  list(): StoredTenantPolicy[] {
    return Array.from(this.records.values(), cloneStoredPolicy);
  }
}

function cloneStoredPolicy(record: StoredTenantPolicy): StoredTenantPolicy {
  return {
    ...record,
    policy: {
      version: record.policy.version,
      rules: record.policy.rules.map((r) => ({ ...r })),
    },
  };
}

export interface TenantPolicyEvaluationRequest {
  tenantId: string;
  intent: PolicyIntent;
  nowSeconds: number;
  tierFallback?: SelfServeTier;
  history?: readonly PolicyHistoryEntry[];
  dryRun?: boolean;
  traceId?: string;
  idempotencyKey?: string;
}

export interface TenantPolicyEvaluationResult extends PolicyDecision {
  tenantId: string;
  tier: SelfServeTier;
  policySource: 'tenant_custom' | 'tier_default';
  dryRun: boolean;
  cacheHit: boolean;
  remediationHints: RemediationHint[];
  traceId?: string;
}

export interface TenantEscrowEvaluationRequest {
  tenantId: string;
  flowId: string;
  escrow: EscrowRecord;
  intent: PolicyIntent;
  nowSeconds: number;
  tierFallback?: SelfServeTier;
  history?: readonly PolicyHistoryEntry[];
  dryRun?: boolean;
  traceId?: string;
}

export interface PolicySimulationReport {
  tenantId: string;
  draftVersion: number;
  baselineVersion: number;
  totalIntents: number;
  wouldAllow: number;
  wouldDeny: number;
  newlyBlockedPaymentIds: string[];
  newlyAllowedPaymentIds: string[];
  violationCountsByCode: Record<string, number>;
}

export interface PolicyAuditEntry {
  timestampSeconds: number;
  tenantId: string;
  paymentId: string;
  kind: 'payment' | 'escrow';
  allowed: boolean;
  policyVersion: number;
  violationCodes: string[];
  dryRun: boolean;
  traceId?: string;
}

export interface SelfServePolicyBackendEvent {
  event:
    | 'self_serve_policy.saved'
    | 'self_serve_policy.evaluated'
    | 'self_serve_policy.escrow_evaluated'
    | 'self_serve_policy.simulated'
    | 'self_serve_policy.error';
  tenantId?: string;
  paymentId?: string;
  allowed?: boolean;
  cacheHit?: boolean;
  dryRun?: boolean;
  policyVersion?: number;
  traceId?: string;
  code?: string;
  durationMs?: number;
}

export interface SelfServePolicyServiceOptions {
  store?: PolicyStore;
  cacheTtlSeconds?: number;
  maxAuditEntries?: number;
  onLog?: (entry: SelfServePolicyBackendEvent) => void;
  escrowTelemetry?: SelfServeEscrowTelemetry;
  clockMs?: () => number;
}

const TENANT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

interface CacheEntry {
  expiresAtSeconds: number;
  result: TenantPolicyEvaluationResult;
}

/**
 * Self-serve policy evaluation service for backend API routes and workers.
 */
export class SelfServePolicyService {
  private readonly store: PolicyStore;
  private readonly cacheTtlSeconds: number;
  private readonly maxAuditEntries: number;
  private readonly onLog: (entry: SelfServePolicyBackendEvent) => void;
  private readonly escrowTelemetry: SelfServeEscrowTelemetry;
  private readonly clockMs: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly auditTrail: PolicyAuditEntry[] = [];
  private readonly counters = new Map<string, number>();

  constructor(options: SelfServePolicyServiceOptions = {}) {
    this.store = options.store ?? new InMemoryPolicyStore();
    this.cacheTtlSeconds = options.cacheTtlSeconds ?? 30;
    this.maxAuditEntries = options.maxAuditEntries ?? 500;
    this.onLog = options.onLog ?? ((entry) => console.info(JSON.stringify({ service: 'backend-self-serve-policy', ...entry })));
    this.escrowTelemetry = options.escrowTelemetry ?? createSelfServeEscrowTelemetry(() => {});
    this.clockMs = options.clockMs ?? (() => Date.now());
  }

  private assertTenantId(tenantId: string): void {
    if (typeof tenantId !== 'string' || !TENANT_ID.test(tenantId)) {
      this.recordError('INVALID_TENANT_ID', tenantId);
      throw new SelfServePolicyBackendError('INVALID_TENANT_ID', 'tenantId must be a valid identifier');
    }
  }

  private inc(metric: string): void {
    this.counters.set(metric, (this.counters.get(metric) ?? 0) + 1);
  }

  private emitLog(entry: SelfServePolicyBackendEvent): void {
    try {
      this.onLog(entry);
    } catch {
      // Observability sinks must never break self-serve evaluation.
    }
  }

  private recordError(code: SelfServeBackendErrorCode, tenantId?: string, traceId?: string): void {
    this.inc(`error.${code.toLowerCase()}`);
    this.emitLog({ event: 'self_serve_policy.error', tenantId, code, traceId });
  }

  private pushAudit(entry: PolicyAuditEntry): void {
    this.auditTrail.push(entry);
    if (this.auditTrail.length > this.maxAuditEntries) {
      this.auditTrail.splice(0, this.auditTrail.length - this.maxAuditEntries);
    }
  }

  /**
   * Validate and persist a tenant's self-serve policy with monotonic version
   * checking to prevent accidental overwrites from concurrent edits.
   */
  upsertTenantPolicy(input: {
    tenantId: string;
    tier: SelfServeTier;
    policy: unknown;
    updatedAtSeconds: number;
    updatedBy: string;
    expectedCurrentVersion?: number;
  }): StoredTenantPolicy {
    this.assertTenantId(input.tenantId);

    let validated: PolicyDocument;
    try {
      validated = validatePolicy(input.policy);
    } catch (err) {
      this.recordError('INVALID_POLICY', input.tenantId);
      throw new SelfServePolicyBackendError(
        'INVALID_POLICY',
        err instanceof Error ? err.message : 'policy validation failed',
      );
    }

    const existing = this.store.get(input.tenantId);
    if (input.expectedCurrentVersion !== undefined) {
      const actualVersion = existing?.policy.version ?? 0;
      if (actualVersion !== input.expectedCurrentVersion) {
        this.recordError('VERSION_CONFLICT', input.tenantId);
        throw new SelfServePolicyBackendError(
          'VERSION_CONFLICT',
          `expected policy version ${input.expectedCurrentVersion}, found ${actualVersion}`,
        );
      }
    }
    if (existing && validated.version <= existing.policy.version) {
      this.recordError('VERSION_CONFLICT', input.tenantId);
      throw new SelfServePolicyBackendError(
        'VERSION_CONFLICT',
        `new policy version ${validated.version} must be greater than current version ${existing.policy.version}`,
      );
    }

    const record: StoredTenantPolicy = {
      tenantId: input.tenantId,
      tier: input.tier,
      policy: validated,
      updatedAtSeconds: input.updatedAtSeconds,
      updatedBy: input.updatedBy,
    };
    this.store.set(record);
    this.invalidateTenantCache(input.tenantId);
    this.inc('policy.saved');
    this.emitLog({
      event: 'self_serve_policy.saved',
      tenantId: input.tenantId,
      policyVersion: validated.version,
    });
    return cloneStoredPolicy(record);
  }

  getTenantPolicy(tenantId: string): StoredTenantPolicy | undefined {
    this.assertTenantId(tenantId);
    return this.store.get(tenantId);
  }

  private invalidateTenantCache(tenantId: string): void {
    const prefix = `${tenantId}::`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  /**
   * Evaluate a payment intent for a self-serve tenant using its stored custom
   * policy or falling back to the tenant's tier baseline policy.
   */
  evaluateForTenant(request: TenantPolicyEvaluationRequest): TenantPolicyEvaluationResult {
    const startedAt = this.clockMs();
    this.assertTenantId(request.tenantId);

    const stored = this.store.get(request.tenantId);
    const tier: SelfServeTier = stored?.tier ?? request.tierFallback ?? 'starter';
    const policySource: 'tenant_custom' | 'tier_default' = stored ? 'tenant_custom' : 'tier_default';
    const activePolicy = stored ? stored.policy : buildSelfServeTierPolicy({ tier });
    const dryRun = Boolean(request.dryRun);

    const cacheKey = request.idempotencyKey
      ? `${request.tenantId}::${activePolicy.version}::${dryRun ? 'dry' : 'live'}::${request.idempotencyKey}`
      : undefined;

    if (cacheKey) {
      const cached = this.cache.get(cacheKey);
      if (cached && cached.expiresAtSeconds > request.nowSeconds) {
        this.inc('evaluation.cache_hit');
        const hitResult: TenantPolicyEvaluationResult = { ...cached.result, cacheHit: true };
        this.emitLog({
          event: 'self_serve_policy.evaluated',
          tenantId: request.tenantId,
          paymentId: hitResult.paymentId,
          allowed: hitResult.allowed,
          cacheHit: true,
          dryRun,
          policyVersion: hitResult.policyVersion,
          traceId: request.traceId,
          durationMs: Math.max(0, this.clockMs() - startedAt),
        });
        return hitResult;
      }
      if (cached) {
        this.cache.delete(cacheKey);
      }
    }

    let decision: PolicyDecision;
    try {
      decision = evaluatePolicy(activePolicy, request.intent, {
        nowSeconds: request.nowSeconds,
        history: request.history,
      });
    } catch (err) {
      const code: SelfServeBackendErrorCode =
        err instanceof PolicyEvaluationError && err.code === 'INVALID_POLICY'
          ? 'INVALID_POLICY'
          : 'INVALID_INTENT';
      this.recordError(code, request.tenantId, request.traceId);
      throw new SelfServePolicyBackendError(
        code,
        err instanceof Error ? err.message : 'policy evaluation failed',
      );
    }

    const remediationHints = buildRemediationHints(decision.violations, tier);
    const result: TenantPolicyEvaluationResult = {
      ...decision,
      tenantId: request.tenantId,
      tier,
      policySource,
      dryRun,
      cacheHit: false,
      remediationHints,
      ...(request.traceId !== undefined ? { traceId: request.traceId } : {}),
    };

    if (cacheKey && this.cacheTtlSeconds > 0) {
      this.cache.set(cacheKey, {
        expiresAtSeconds: request.nowSeconds + this.cacheTtlSeconds,
        result,
      });
    }

    this.inc(result.allowed ? 'evaluation.allowed' : 'evaluation.denied');
    this.pushAudit({
      timestampSeconds: request.nowSeconds,
      tenantId: request.tenantId,
      paymentId: result.paymentId,
      kind: 'payment',
      allowed: result.allowed,
      policyVersion: result.policyVersion,
      violationCodes: result.violations.map((v) => v.code),
      dryRun,
      traceId: request.traceId,
    });
    this.emitLog({
      event: 'self_serve_policy.evaluated',
      tenantId: request.tenantId,
      paymentId: result.paymentId,
      allowed: result.allowed,
      cacheHit: false,
      dryRun,
      policyVersion: result.policyVersion,
      traceId: request.traceId,
      durationMs: Math.max(0, this.clockMs() - startedAt),
    });

    return result;
  }

  /**
   * Evaluate a self-serve escrow release for a tenant, combining tier baseline,
   * optional tenant custom policy, and escrow binding checks.
   */
  evaluateEscrowForTenant(request: TenantEscrowEvaluationRequest): SelfServeEscrowDecision {
    const startedAt = this.clockMs();
    this.assertTenantId(request.tenantId);

    const stored = this.store.get(request.tenantId);
    const tier: SelfServeTier = stored?.tier ?? request.tierFallback ?? 'starter';

    let decision: SelfServeEscrowDecision;
    try {
      decision = evaluateSelfServeEscrowFlow(
        {
          tenantId: request.tenantId,
          flowId: request.flowId,
          tier,
          escrow: request.escrow,
          intent: request.intent,
          nowSeconds: request.nowSeconds,
          customPolicy: stored?.policy,
          history: request.history,
          dryRun: request.dryRun,
          traceId: request.traceId,
        },
        {
          telemetry: this.escrowTelemetry,
          clockMs: this.clockMs,
        },
      );
    } catch (err) {
      let code: SelfServeBackendErrorCode = 'INVALID_ESCROW';
      if (err instanceof SelfServePolicyEvaluationError) {
        if (err.code === 'INVALID_POLICY') code = 'INVALID_POLICY';
        else if (err.code === 'INVALID_INTENT') code = 'INVALID_INTENT';
        else if (err.code === 'INVALID_TENANT_ID') code = 'INVALID_TENANT_ID';
      }
      this.recordError(code, request.tenantId, request.traceId);
      throw new SelfServePolicyBackendError(
        code,
        err instanceof Error ? err.message : 'escrow policy evaluation failed',
      );
    }

    this.inc(decision.releaseAllowed ? 'escrow_evaluation.allowed' : 'escrow_evaluation.denied');
    this.pushAudit({
      timestampSeconds: request.nowSeconds,
      tenantId: request.tenantId,
      paymentId: decision.paymentId,
      kind: 'escrow',
      allowed: decision.releaseAllowed,
      policyVersion: decision.evaluatedCustomPolicyVersion ?? decision.policyVersion,
      violationCodes: decision.violations.map((v) => v.code),
      dryRun: decision.dryRun,
      traceId: request.traceId,
    });
    this.emitLog({
      event: 'self_serve_policy.escrow_evaluated',
      tenantId: request.tenantId,
      paymentId: decision.paymentId,
      allowed: decision.releaseAllowed,
      dryRun: decision.dryRun,
      policyVersion: decision.evaluatedCustomPolicyVersion ?? decision.policyVersion,
      traceId: request.traceId,
      durationMs: Math.max(0, this.clockMs() - startedAt),
    });

    return decision;
  }

  /**
   * Simulate a candidate self-serve policy draft against sample payment intents
   * and report impact relative to the tenant's currently active policy.
   */
  simulatePolicyDraft(input: {
    tenantId: string;
    draftPolicy: unknown;
    sampleIntents: readonly PolicyIntent[];
    nowSeconds: number;
    tierFallback?: SelfServeTier;
    history?: readonly PolicyHistoryEntry[];
  }): PolicySimulationReport {
    this.assertTenantId(input.tenantId);

    let validatedDraft: PolicyDocument;
    try {
      validatedDraft = validatePolicy(input.draftPolicy);
    } catch (err) {
      this.recordError('INVALID_POLICY', input.tenantId);
      throw new SelfServePolicyBackendError(
        'INVALID_POLICY',
        err instanceof Error ? err.message : 'draft policy is invalid',
      );
    }

    const stored = this.store.get(input.tenantId);
    const baselinePolicy = stored
      ? stored.policy
      : buildSelfServeTierPolicy({ tier: input.tierFallback ?? 'starter' });

    let wouldAllow = 0;
    let wouldDeny = 0;
    const newlyBlockedPaymentIds: string[] = [];
    const newlyAllowedPaymentIds: string[] = [];
    const violationCountsByCode: Record<string, number> = {};

    for (const intent of input.sampleIntents) {
      let baseDecision: PolicyDecision;
      let draftDecision: PolicyDecision;
      try {
        baseDecision = evaluatePolicy(baselinePolicy, intent, {
          nowSeconds: input.nowSeconds,
          history: input.history,
        });
        draftDecision = evaluatePolicy(validatedDraft, intent, {
          nowSeconds: input.nowSeconds,
          history: input.history,
        });
      } catch (err) {
        this.recordError('INVALID_INTENT', input.tenantId);
        throw new SelfServePolicyBackendError(
          'INVALID_INTENT',
          err instanceof Error ? err.message : 'sample intent is invalid',
        );
      }

      if (draftDecision.allowed) {
        wouldAllow += 1;
      } else {
        wouldDeny += 1;
        for (const v of draftDecision.violations as PolicyViolation[]) {
          violationCountsByCode[v.code] = (violationCountsByCode[v.code] ?? 0) + 1;
        }
      }

      if (baseDecision.allowed && !draftDecision.allowed) {
        newlyBlockedPaymentIds.push(intent.paymentId);
      } else if (!baseDecision.allowed && draftDecision.allowed) {
        newlyAllowedPaymentIds.push(intent.paymentId);
      }
    }

    this.inc('policy.simulated');
    this.emitLog({
      event: 'self_serve_policy.simulated',
      tenantId: input.tenantId,
      policyVersion: validatedDraft.version,
    });

    return {
      tenantId: input.tenantId,
      draftVersion: validatedDraft.version,
      baselineVersion: baselinePolicy.version,
      totalIntents: input.sampleIntents.length,
      wouldAllow,
      wouldDeny,
      newlyBlockedPaymentIds,
      newlyAllowedPaymentIds,
      violationCountsByCode,
    };
  }

  getAuditTrail(tenantId?: string): readonly PolicyAuditEntry[] {
    if (!tenantId) return [...this.auditTrail];
    return this.auditTrail.filter((e) => e.tenantId === tenantId);
  }

  getMetricsSnapshot(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.counters);
  }
}
