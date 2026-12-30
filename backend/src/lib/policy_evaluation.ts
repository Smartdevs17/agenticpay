/**
 * Backend self-serve policy evaluation service (#1719).
 *
 * Wraps the dependency-free contract module (`contracts/escrow/policy_evaluation`)
 * with:
 * - Tenant policy lifecycle storage (version-monotonic upserts, suspend/resume)
 * - Per-tenant rolling 24h payment history tracking (for daily volume & velocity)
 * - Bounded decision audit trail with deterministic `sspe_*` fingerprints
 * - Dry-run draft policy preview (`previewDraftPolicy`) without state mutation
 * - First-class observability hooks: structured JSON logs, metrics counters &
 *   latency stats, and trace spans — isolated so observability failures never
 *   break policy evaluation.
 */

import {
  PolicyEvaluationError,
  ROLLING_DAY_SECONDS,
  SelfServePolicyError,
  evaluateSelfServePolicy,
  simulateSelfServePolicyBatch,
  validateSelfServeTenantPolicy,
  type EscrowRecord,
  type SelfServeEvaluationRequest,
  type SelfServeFlowKind,
  type SelfServeHistoryEntry,
  type SelfServeOutcome,
  type SelfServePolicyDecision,
  type SelfServeSimulationSummary,
  type SelfServeTenantPolicy,
  type SelfServeTier,
  type ValidatedSelfServeTenantPolicy,
} from '../../../contracts/escrow/policy_evaluation/index.js';

export type {
  EscrowRecord,
  SelfServeEvaluationRequest,
  SelfServeFlowKind,
  SelfServeHistoryEntry,
  SelfServeOutcome,
  SelfServePolicyDecision,
  SelfServeSimulationSummary,
  SelfServeTenantPolicy,
  SelfServeTier,
  ValidatedSelfServeTenantPolicy,
};
export { PolicyEvaluationError, SelfServePolicyError };

export type SelfServePolicyLogEventName =
  | 'self_serve_policy.evaluated'
  | 'self_serve_policy.review_required'
  | 'self_serve_policy.denied'
  | 'self_serve_policy.error'
  | 'self_serve_policy.updated'
  | 'self_serve_policy.previewed';

export interface SelfServePolicyLogEvent {
  readonly service: 'self-serve-policy-evaluation';
  readonly event: SelfServePolicyLogEventName;
  readonly timestamp: number;
  readonly tenantId: string;
  readonly requestId?: string;
  readonly traceId?: string;
  readonly flow?: SelfServeFlowKind;
  readonly tier?: SelfServeTier;
  readonly policyVersion?: number;
  readonly outcome?: SelfServeOutcome;
  readonly dryRun?: boolean;
  readonly violationCodes?: readonly string[];
  readonly auditFingerprint?: string;
  readonly durationMs?: number;
  readonly actor?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface SelfServePolicyLogger {
  log(event: SelfServePolicyLogEvent): void;
}

export function createConsoleSelfServePolicyLogger(
  write: (line: string) => void = (line) => console.info(line),
): SelfServePolicyLogger {
  return {
    log(event) {
      try {
        write(JSON.stringify(event));
      } catch {
        // Logging must never break policy evaluation.
      }
    },
  };
}

export interface SelfServePolicyTraceSpan {
  readonly spanName: 'self_serve.policy.evaluate' | 'self_serve.policy.preview';
  readonly traceId: string;
  readonly tenantId: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

export interface SelfServePolicyTracer {
  recordSpan(span: SelfServePolicyTraceSpan): void;
  getSpans(): readonly SelfServePolicyTraceSpan[];
}

export function createInMemorySelfServePolicyTracer(maxSpans = 500): SelfServePolicyTracer {
  const spans: SelfServePolicyTraceSpan[] = [];
  return {
    recordSpan(span) {
      try {
        spans.push(span);
        if (spans.length > maxSpans) {
          spans.splice(0, spans.length - maxSpans);
        }
      } catch {
        // Tracing must never break policy evaluation.
      }
    },
    getSpans: () => [...spans],
  };
}

export interface SelfServePolicyMetricsSnapshot {
  readonly evaluationsTotal: number;
  readonly allowedTotal: number;
  readonly reviewRequiredTotal: number;
  readonly deniedTotal: number;
  readonly dryRunTotal: number;
  readonly errorTotal: number;
  readonly previewsTotal: number;
  readonly policyUpdatesTotal: number;
  readonly byFlow: Readonly<Record<string, number>>;
  readonly byTier: Readonly<Record<string, number>>;
  readonly byViolationCode: Readonly<Record<string, number>>;
  readonly latency: {
    readonly totalDurationMs: number;
    readonly maxDurationMs: number;
    readonly lastDurationMs: number;
  };
}

export interface SelfServePolicyMetrics {
  recordEvaluation(decision: SelfServePolicyDecision, durationMs: number): void;
  recordError(flow: string | undefined, durationMs: number): void;
  recordPreview(): void;
  recordPolicyUpdate(tier: SelfServeTier): void;
  snapshot(): SelfServePolicyMetricsSnapshot;
}

export function createSelfServePolicyMetrics(): SelfServePolicyMetrics {
  let evaluationsTotal = 0;
  let allowedTotal = 0;
  let reviewRequiredTotal = 0;
  let deniedTotal = 0;
  let dryRunTotal = 0;
  let errorTotal = 0;
  let previewsTotal = 0;
  let policyUpdatesTotal = 0;
  let totalDurationMs = 0;
  let maxDurationMs = 0;
  let lastDurationMs = 0;

  const byFlow = new Map<string, number>();
  const byTier = new Map<string, number>();
  const byViolationCode = new Map<string, number>();

  const bump = (map: Map<string, number>, key: string) => {
    map.set(key, (map.get(key) ?? 0) + 1);
  };

  return {
    recordEvaluation(decision, durationMs) {
      evaluationsTotal += 1;
      if (decision.outcome === 'allow') allowedTotal += 1;
      else if (decision.outcome === 'require_review') reviewRequiredTotal += 1;
      else deniedTotal += 1;
      if (decision.dryRun) dryRunTotal += 1;

      bump(byFlow, decision.flow);
      bump(byTier, decision.tier);
      for (const v of decision.violations) {
        bump(byViolationCode, v.code);
      }

      const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
      totalDurationMs += safeDuration;
      lastDurationMs = safeDuration;
      if (safeDuration > maxDurationMs) maxDurationMs = safeDuration;
    },
    recordError(flow, durationMs) {
      errorTotal += 1;
      if (flow) bump(byFlow, flow);
      const safeDuration = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
      totalDurationMs += safeDuration;
      lastDurationMs = safeDuration;
      if (safeDuration > maxDurationMs) maxDurationMs = safeDuration;
    },
    recordPreview() {
      previewsTotal += 1;
    },
    recordPolicyUpdate(tier) {
      policyUpdatesTotal += 1;
      bump(byTier, tier);
    },
    snapshot() {
      return {
        evaluationsTotal,
        allowedTotal,
        reviewRequiredTotal,
        deniedTotal,
        dryRunTotal,
        errorTotal,
        previewsTotal,
        policyUpdatesTotal,
        byFlow: Object.fromEntries(byFlow),
        byTier: Object.fromEntries(byTier),
        byViolationCode: Object.fromEntries(byViolationCode),
        latency: {
          totalDurationMs,
          maxDurationMs,
          lastDurationMs,
        },
      };
    },
  };
}

export interface SelfServePolicyAuditRecord {
  readonly decision: SelfServePolicyDecision;
  readonly recordedAt: number;
  readonly traceId?: string;
}

export interface SelfServePolicyStore {
  getPolicy(tenantId: string): ValidatedSelfServeTenantPolicy | undefined;
  savePolicy(policy: ValidatedSelfServeTenantPolicy): void;
  getHistory(tenantId: string, nowSeconds: number): readonly SelfServeHistoryEntry[];
  appendHistory(tenantId: string, entry: SelfServeHistoryEntry, nowSeconds: number): void;
  appendAudit(record: SelfServePolicyAuditRecord): void;
  getAuditTrail(tenantId: string, limit?: number): readonly SelfServePolicyAuditRecord[];
}

export class InMemorySelfServePolicyStore implements SelfServePolicyStore {
  private readonly policies = new Map<string, ValidatedSelfServeTenantPolicy>();
  private readonly histories = new Map<string, SelfServeHistoryEntry[]>();
  private readonly audits = new Map<string, SelfServePolicyAuditRecord[]>();
  private readonly maxAuditPerTenant: number;

  constructor(maxAuditPerTenant = 1_000) {
    this.maxAuditPerTenant = maxAuditPerTenant;
  }

  getPolicy(tenantId: string): ValidatedSelfServeTenantPolicy | undefined {
    return this.policies.get(tenantId);
  }

  savePolicy(policy: ValidatedSelfServeTenantPolicy): void {
    this.policies.set(policy.tenantId, policy);
  }

  getHistory(tenantId: string, nowSeconds: number): readonly SelfServeHistoryEntry[] {
    const entries = this.histories.get(tenantId) ?? [];
    const cutoff = nowSeconds - ROLLING_DAY_SECONDS;
    const active = entries.filter((e) => e.at >= cutoff);
    if (active.length !== entries.length) {
      this.histories.set(tenantId, active);
    }
    return [...active];
  }

  appendHistory(tenantId: string, entry: SelfServeHistoryEntry, nowSeconds: number): void {
    const active = [...this.getHistory(tenantId, nowSeconds), entry];
    this.histories.set(tenantId, active);
  }

  appendAudit(record: SelfServePolicyAuditRecord): void {
    const list = this.audits.get(record.decision.tenantId) ?? [];
    list.push(record);
    if (list.length > this.maxAuditPerTenant) {
      list.splice(0, list.length - this.maxAuditPerTenant);
    }
    this.audits.set(record.decision.tenantId, list);
  }

  getAuditTrail(tenantId: string, limit = 50): readonly SelfServePolicyAuditRecord[] {
    const list = this.audits.get(tenantId) ?? [];
    if (limit <= 0) return [];
    return list.slice(-limit);
  }
}

export interface SelfServeBackendEvaluationInput extends Omit<SelfServeEvaluationRequest, 'nowSeconds' | 'history'> {
  readonly tenantId: string;
  readonly nowSeconds?: number;
  readonly history?: readonly SelfServeHistoryEntry[];
  /** When true (default), an `allow` non-dry-run decision is automatically recorded into rolling history. */
  readonly recordOnAllow?: boolean;
}

export interface SelfServePolicyEvaluatorOptions {
  readonly store?: SelfServePolicyStore;
  readonly logger?: SelfServePolicyLogger;
  readonly metrics?: SelfServePolicyMetrics;
  readonly tracer?: SelfServePolicyTracer;
  readonly nowSeconds?: () => number;
  readonly nowMs?: () => number;
}

export class SelfServePolicyEvaluator {
  private readonly store: SelfServePolicyStore;
  private readonly logger: SelfServePolicyLogger;
  private readonly metrics: SelfServePolicyMetrics;
  private readonly tracer: SelfServePolicyTracer;
  private readonly nowSeconds: () => number;
  private readonly nowMs: () => number;

  constructor(options: SelfServePolicyEvaluatorOptions = {}) {
    this.store = options.store ?? new InMemorySelfServePolicyStore();
    this.logger = options.logger ?? createConsoleSelfServePolicyLogger();
    this.metrics = options.metrics ?? createSelfServePolicyMetrics();
    this.tracer = options.tracer ?? createInMemorySelfServePolicyTracer();
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  /**
   * Validate and persist a tenant's self-serve policy profile.
   * Enforces monotonically non-decreasing policy versions to prevent stale-write rollbacks.
   */
  upsertTenantPolicy(
    policyInput: SelfServeTenantPolicy | unknown,
    actor = 'self-serve-user',
  ): ValidatedSelfServeTenantPolicy {
    const validated = validateSelfServeTenantPolicy(policyInput);
    const existing = this.store.getPolicy(validated.tenantId);
    if (existing && validated.policy.version < existing.policy.version) {
      throw new SelfServePolicyError(
        'POLICY_CONFLICT',
        `policy version ${validated.policy.version} cannot be lower than active version ${existing.policy.version}`,
      );
    }

    this.store.savePolicy(validated);
    this.metrics.recordPolicyUpdate(validated.tier);
    this.logger.log({
      service: 'self-serve-policy-evaluation',
      event: 'self_serve_policy.updated',
      timestamp: this.nowSeconds(),
      tenantId: validated.tenantId,
      tier: validated.tier,
      policyVersion: validated.policy.version,
      actor,
    });
    return validated;
  }

  /** Suspend a tenant's self-serve evaluation (fail-closed until resumed). */
  suspendTenant(tenantId: string, reason: string, actor = 'compliance'): ValidatedSelfServeTenantPolicy {
    const existing = this.store.getPolicy(tenantId);
    if (!existing) {
      throw new SelfServePolicyError('INVALID_TENANT_POLICY', `tenant ${tenantId} policy not found`);
    }
    return this.upsertTenantPolicy(
      {
        ...existing,
        enabled: false,
        suspendedReason: reason,
        updatedAt: this.nowSeconds(),
      },
      actor,
    );
  }

  /** Resume a previously suspended tenant policy. */
  resumeTenant(tenantId: string, actor = 'compliance'): ValidatedSelfServeTenantPolicy {
    const existing = this.store.getPolicy(tenantId);
    if (!existing) {
      throw new SelfServePolicyError('INVALID_TENANT_POLICY', `tenant ${tenantId} policy not found`);
    }
    const { suspendedReason: _removed, ...rest } = existing;
    return this.upsertTenantPolicy(
      {
        ...rest,
        enabled: true,
        updatedAt: this.nowSeconds(),
      },
      actor,
    );
  }

  getTenantPolicy(tenantId: string): ValidatedSelfServeTenantPolicy | undefined {
    return this.store.getPolicy(tenantId);
  }

  recordCompletedPayment(tenantId: string, entry: SelfServeHistoryEntry, nowSeconds?: number): void {
    this.store.appendHistory(tenantId, entry, nowSeconds ?? this.nowSeconds());
  }

  /**
   * Evaluate one self-serve payment/escrow request with full observability.
   * Fails closed when the tenant has no registered policy.
   */
  evaluate(input: SelfServeBackendEvaluationInput): SelfServePolicyDecision {
    const startedAtMs = this.nowMs();
    const nowSec = input.nowSeconds ?? this.nowSeconds();
    const traceId = input.traceId ?? `trace_${input.requestId}`;

    const tenantPolicy = this.store.getPolicy(input.tenantId);
    if (!tenantPolicy) {
      const durationMs = Math.max(0, this.nowMs() - startedAtMs);
      this.metrics.recordError(input.flow, durationMs);
      this.logger.log({
        service: 'self-serve-policy-evaluation',
        event: 'self_serve_policy.error',
        timestamp: nowSec,
        tenantId: input.tenantId,
        requestId: input.requestId,
        traceId,
        flow: input.flow,
        durationMs,
        errorCode: 'TENANT_POLICY_NOT_FOUND',
        errorMessage: `no self-serve policy configured for tenant ${input.tenantId}`,
      });
      this.tracer.recordSpan({
        spanName: 'self_serve.policy.evaluate',
        traceId,
        tenantId: input.tenantId,
        startedAtMs,
        durationMs,
        status: 'error',
        attributes: {
          flow: input.flow,
          errorCode: 'TENANT_POLICY_NOT_FOUND',
        },
      });
      throw new SelfServePolicyError(
        'INVALID_TENANT_POLICY',
        `no self-serve policy configured for tenant ${input.tenantId}`,
      );
    }

    const storedHistory = this.store.getHistory(input.tenantId, nowSec);
    const mergedHistory = input.history ? [...storedHistory, ...input.history] : storedHistory;

    try {
      const decision = evaluateSelfServePolicy(tenantPolicy, {
        requestId: input.requestId,
        flow: input.flow,
        intent: input.intent,
        nowSeconds: nowSec,
        ...(input.escrow !== undefined ? { escrow: input.escrow } : {}),
        history: mergedHistory,
        dryRun: input.dryRun,
        traceId,
      });

      const durationMs = Math.max(0, this.nowMs() - startedAtMs);
      this.metrics.recordEvaluation(decision, durationMs);

      if (!decision.dryRun) {
        this.store.appendAudit({
          decision,
          recordedAt: nowSec,
          traceId,
        });
        if (decision.outcome === 'allow' && input.recordOnAllow !== false) {
          this.store.appendHistory(
            input.tenantId,
            {
              at: nowSec,
              amountMinor: input.intent.amountMinor,
              currency: input.intent.currency,
              destination: input.intent.destination,
              flow: input.flow,
            },
            nowSec,
          );
        }
      }

      const eventName: SelfServePolicyLogEventName =
        decision.outcome === 'allow'
          ? 'self_serve_policy.evaluated'
          : decision.outcome === 'require_review'
            ? 'self_serve_policy.review_required'
            : 'self_serve_policy.denied';

      this.logger.log({
        service: 'self-serve-policy-evaluation',
        event: eventName,
        timestamp: nowSec,
        tenantId: decision.tenantId,
        requestId: decision.requestId,
        traceId,
        flow: decision.flow,
        tier: decision.tier,
        policyVersion: decision.policyVersion,
        outcome: decision.outcome,
        dryRun: decision.dryRun,
        violationCodes: decision.violations.map((v) => v.code),
        auditFingerprint: decision.auditFingerprint,
        durationMs,
      });

      this.tracer.recordSpan({
        spanName: 'self_serve.policy.evaluate',
        traceId,
        tenantId: decision.tenantId,
        startedAtMs,
        durationMs,
        status: 'ok',
        attributes: {
          flow: decision.flow,
          tier: decision.tier,
          outcome: decision.outcome,
          dryRun: decision.dryRun,
          violationsCount: decision.violations.length,
          auditFingerprint: decision.auditFingerprint,
        },
      });

      return decision;
    } catch (err) {
      const durationMs = Math.max(0, this.nowMs() - startedAtMs);
      const errorCode =
        err instanceof SelfServePolicyError || err instanceof PolicyEvaluationError
          ? err.code
          : 'EVALUATION_ERROR';
      const errorMessage = err instanceof Error ? err.message : String(err);

      this.metrics.recordError(input.flow, durationMs);
      this.logger.log({
        service: 'self-serve-policy-evaluation',
        event: 'self_serve_policy.error',
        timestamp: nowSec,
        tenantId: input.tenantId,
        requestId: input.requestId,
        traceId,
        flow: input.flow,
        tier: tenantPolicy.tier,
        policyVersion: tenantPolicy.policy.version,
        durationMs,
        errorCode,
        errorMessage,
      });
      this.tracer.recordSpan({
        spanName: 'self_serve.policy.evaluate',
        traceId,
        tenantId: input.tenantId,
        startedAtMs,
        durationMs,
        status: 'error',
        attributes: {
          flow: input.flow,
          errorCode,
        },
      });
      throw err;
    }
  }

  /**
   * Preview a draft self-serve policy against sample requests without persisting
   * the draft or mutating rolling history/audit logs.
   */
  previewDraftPolicy(
    draftPolicy: SelfServeTenantPolicy | unknown,
    sampleRequests: readonly SelfServeEvaluationRequest[],
    traceId?: string,
  ): SelfServeSimulationSummary {
    const startedAtMs = this.nowMs();
    const summary = simulateSelfServePolicyBatch(draftPolicy, sampleRequests);
    const durationMs = Math.max(0, this.nowMs() - startedAtMs);

    this.metrics.recordPreview();
    this.logger.log({
      service: 'self-serve-policy-evaluation',
      event: 'self_serve_policy.previewed',
      timestamp: this.nowSeconds(),
      tenantId: summary.tenantId,
      policyVersion: summary.policyVersion,
      dryRun: true,
      traceId,
      durationMs,
    });
    this.tracer.recordSpan({
      spanName: 'self_serve.policy.preview',
      traceId: traceId ?? `preview_${summary.tenantId}_v${summary.policyVersion}`,
      tenantId: summary.tenantId,
      startedAtMs,
      durationMs,
      status: 'ok',
      attributes: {
        total: summary.total,
        allowed: summary.allowed,
        requireReview: summary.requireReview,
        denied: summary.denied,
      },
    });
    return summary;
  }

  getAuditTrail(tenantId: string, limit?: number): readonly SelfServePolicyAuditRecord[] {
    return this.store.getAuditTrail(tenantId, limit);
  }

  getMetricsSnapshot(): SelfServePolicyMetricsSnapshot {
    return this.metrics.snapshot();
  }

  getTraces(): readonly SelfServePolicyTraceSpan[] {
    return this.tracer.getSpans();
  }
}
