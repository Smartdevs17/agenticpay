/**
 * Backend self-serve policy evaluation service with per-tenant rule overrides & audit trail (#1719).
 */

import {
  DEFAULT_SELF_SERVE_RULES,
  evaluateSelfServePolicy,
  type PolicyEvaluationResult,
  type PolicyTelemetryEvent,
  type SelfServePolicyContext,
  type SelfServePolicyRule,
} from '../../../contracts/escrow/policy_evaluation/index';

export class SelfServePolicyService {
  private readonly tenantRules = new Map<string, readonly SelfServePolicyRule[]>();
  private readonly auditLog: PolicyEvaluationResult[] = [];
  private readonly clock: () => number;
  private readonly onTelemetry?: (event: PolicyTelemetryEvent) => void;
  private readonly maxAuditEntries: number;

  constructor(options: {
    clock?: () => number;
    onTelemetry?: (event: PolicyTelemetryEvent) => void;
    maxAuditEntries?: number;
  } = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.onTelemetry = options.onTelemetry;
    this.maxAuditEntries = options.maxAuditEntries ?? 1_000;
  }

  setTenantRules(tenantId: string, customRules: readonly SelfServePolicyRule[]): void {
    if (!tenantId.trim()) throw new Error('tenantId is required');
    this.tenantRules.set(tenantId, [...DEFAULT_SELF_SERVE_RULES, ...customRules]);
  }

  evaluate(ctx: SelfServePolicyContext): PolicyEvaluationResult {
    const rules = this.tenantRules.get(ctx.tenantId) ?? DEFAULT_SELF_SERVE_RULES;
    const result = evaluateSelfServePolicy(ctx, rules, {
      clock: this.clock,
      onTelemetry: this.onTelemetry,
    });

    if (!ctx.dryRun) {
      if (this.auditLog.length >= this.maxAuditEntries) {
        this.auditLog.shift();
      }
      this.auditLog.push(result);
    }
    return result;
  }

  getAuditLog(tenantId?: string): readonly PolicyEvaluationResult[] {
    if (!tenantId) return [...this.auditLog];
    return this.auditLog.filter((entry) => entry.tenantId === tenantId);
  }
}
