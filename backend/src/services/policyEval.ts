/**
 * backend/src/services/policyEval.ts
 *
 * Pure, side-effect-free Policy Decision Point (PDP) for AgenticPay (#1628).
 *
 * Separates authorization/compliance *decisions* from HTTP/transport
 * *enforcement* (`../middleware/enforce.ts`):
 *  - Zero Express/HTTP coupling, zero I/O, deterministic evaluation given an
 *    explicit `PolicyEvaluationInput`.
 *  - Supports standard combining algorithms (`deny-overrides`,
 *    `permit-overrides`, `first-applicable`), declarative domain conditions
 *    (tenant isolation, roles, scopes, regions, spend caps, MFA thresholds,
 *    quotas, feature flags, UTC windows), custom pure predicates, and typed
 *    obligations.
 *  - Emits full evaluation traces and observability hooks (metrics, logs,
 *    spans) on every decision.
 */

export type PolicyEffect = 'permit' | 'deny';

export type DecisionEffect = PolicyEffect | 'not_applicable' | 'indeterminate';

export type CombiningAlgorithm =
  | 'deny-overrides'
  | 'permit-overrides'
  | 'first-applicable';

export type ResourceSensitivity =
  | 'public'
  | 'internal'
  | 'confidential'
  | 'restricted';

export class PolicyConfigError extends Error {
  readonly code = 'ERR_POLICY_CONFIG_INVALID';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(message: string, details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'PolicyConfigError';
    this.details = details;
    Object.setPrototypeOf(this, PolicyConfigError.prototype);
  }
}

export interface PolicySubject {
  readonly id: string;
  readonly tenantId?: string;
  readonly roles: readonly string[];
  readonly scopes?: readonly string[];
  readonly tier?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface PolicyResource {
  readonly type: string;
  readonly id?: string;
  readonly tenantId?: string;
  readonly ownerId?: string;
  readonly sensitivity?: ResourceSensitivity;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface PolicyEnvironment {
  readonly timestampIso?: string;
  readonly ipAddress?: string;
  readonly region?: string;
  readonly amountMinor?: number;
  readonly currency?: string;
  readonly mfaVerified?: boolean;
  readonly featureFlags?: Readonly<Record<string, boolean>>;
  readonly quotaRemaining?: number;
}

export interface PolicyEvaluationInput {
  readonly requestId?: string;
  readonly subject: PolicySubject;
  readonly action: string;
  readonly resource: PolicyResource;
  readonly environment?: PolicyEnvironment;
}

export type PolicyObligationType =
  | 'audit_log'
  | 'require_step_up_mfa'
  | 'rate_limit_header'
  | 'redact_fields'
  | 'custom';

export interface PolicyObligation {
  readonly id: string;
  readonly type: PolicyObligationType;
  readonly mandatory?: boolean;
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface PolicyCondition {
  /** Subject must hold at least one of these roles. */
  readonly rolesAny?: readonly string[];
  /** Subject must hold all of these roles. */
  readonly rolesAll?: readonly string[];
  /** Subject must hold all of these scopes. */
  readonly scopesAll?: readonly string[];
  /** Require `subject.tenantId` and `resource.tenantId` to be non-empty and equal. */
  readonly requireSameTenant?: boolean;
  /** Require subject to be `resource.ownerId` OR hold at least one bypass role. */
  readonly requireOwnerOrRoles?: readonly string[];
  /** Allowed ISO region/country codes (case-insensitive). */
  readonly allowedRegions?: readonly string[];
  /** Blocked ISO region/country codes (case-insensitive). */
  readonly blockedRegions?: readonly string[];
  /** Maximum permitted transaction/operation amount in minor units. */
  readonly maxAmountMinor?: number;
  /** Require `environment.mfaVerified === true` when `amountMinor` exceeds threshold. */
  readonly requireMfaAboveMinor?: number;
  /** Feature flag that must evaluate to `true` in `environment.featureFlags`. */
  readonly requiredFeatureFlag?: string;
  /** Minimum remaining quota required in `environment.quotaRemaining`. */
  readonly minQuotaRemaining?: number;
  /** Inclusive UTC hour window `[startHour, endHour]` (`0..23`). */
  readonly activeWindowUtcHours?: readonly [number, number];
  /** Pure custom predicate for complex domain invariants. */
  readonly predicate?: (input: PolicyEvaluationInput) => boolean;
}

export interface PolicyRule {
  readonly id: string;
  readonly description?: string;
  /** Higher priority rules evaluate earlier (`0` default). Ties preserve declaration order. */
  readonly priority?: number;
  readonly effect: PolicyEffect;
  /** Exact action names or prefix wildcards (`payments:*`, `*`). */
  readonly actions: readonly string[];
  /** Exact resource types or prefix wildcards (`payout:*`, `*`). */
  readonly resourceTypes: readonly string[];
  readonly conditions?: PolicyCondition;
  readonly reasonCode: string;
  readonly obligations?: readonly PolicyObligation[];
}

export interface PolicySet {
  readonly id: string;
  readonly version: string;
  readonly algorithm: CombiningAlgorithm;
  /** Fallback effect when zero rules match (`'deny'` default for fail-closed safety). */
  readonly defaultEffect?: 'deny' | 'not_applicable';
  readonly rules: readonly PolicyRule[];
}

export interface RuleEvaluationStep {
  readonly ruleId: string;
  readonly effect: PolicyEffect;
  readonly matched: boolean;
  readonly reason: string;
}

export interface PolicyDecision {
  readonly decisionId: string;
  readonly effect: DecisionEffect;
  readonly allowed: boolean;
  readonly policySetId: string;
  readonly policyVersion: string;
  readonly algorithm: CombiningAlgorithm;
  readonly matchedRuleIds: readonly string[];
  readonly decidingRuleId: string | null;
  readonly reasonCodes: readonly string[];
  readonly obligations: readonly PolicyObligation[];
  readonly trace: readonly RuleEvaluationStep[];
  readonly durationMs: number;
  readonly errorMessage?: string;
}

export interface PolicyMetrics {
  increment?(name: string, labels?: Record<string, string>): void;
  observe?(name: string, value: number, labels?: Record<string, string>): void;
}

export interface PolicyLogger {
  info?(message: string, fields?: Record<string, unknown>): void;
  warn?(message: string, fields?: Record<string, unknown>): void;
  error?(message: string, fields?: Record<string, unknown>): void;
}

export interface PolicyTraceSpan {
  setAttribute?(key: string, value: string | number | boolean): void;
  recordException?(err: unknown): void;
  end(): void;
}

export interface PolicyTracer {
  startSpan(
    name: string,
    attributes?: Record<string, string | number | boolean>
  ): PolicyTraceSpan;
}

export interface PolicyEvaluatorOptions {
  readonly metrics?: PolicyMetrics;
  readonly logger?: PolicyLogger;
  readonly tracer?: PolicyTracer;
  readonly nowMs?: () => number;
}

export interface PolicyEvaluator {
  evaluate(input: PolicyEvaluationInput): PolicyDecision;
  withPolicySet(nextSet: PolicySet): PolicyEvaluator;
  readonly policySet: Readonly<PolicySet>;
}

function matchesPattern(candidate: string, patterns: readonly string[]): boolean {
  const normalized = candidate.trim();
  if (!normalized) return false;
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim();
    if (pattern === '*' || pattern === normalized) return true;
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      if (normalized.startsWith(prefix)) return true;
    }
  }
  return false;
}

function validatePolicySet(policySet: PolicySet): void {
  if (!policySet.id?.trim()) {
    throw new PolicyConfigError('PolicySet.id must be a non-empty string');
  }
  if (!policySet.version?.trim()) {
    throw new PolicyConfigError('PolicySet.version must be a non-empty string');
  }
  const seenIds = new Set<string>();
  for (const rule of policySet.rules) {
    if (!rule.id?.trim()) {
      throw new PolicyConfigError('PolicyRule.id must be a non-empty string');
    }
    if (seenIds.has(rule.id)) {
      throw new PolicyConfigError(`Duplicate PolicyRule.id: ${rule.id}`, { ruleId: rule.id });
    }
    seenIds.add(rule.id);
    if (!rule.actions || rule.actions.length === 0) {
      throw new PolicyConfigError(`PolicyRule ${rule.id} must declare at least one action`);
    }
    if (!rule.resourceTypes || rule.resourceTypes.length === 0) {
      throw new PolicyConfigError(`PolicyRule ${rule.id} must declare at least one resourceType`);
    }
    if (!rule.reasonCode?.trim()) {
      throw new PolicyConfigError(`PolicyRule ${rule.id} must declare a non-empty reasonCode`);
    }
  }
}

function evaluateCondition(
  cond: PolicyCondition | undefined,
  effect: PolicyEffect,
  input: PolicyEvaluationInput
): { matched: boolean; reason: string } {
  if (!cond) return { matched: true, reason: 'unconditional' };

  const { subject, resource, environment } = input;
  const roleSet = new Set(subject.roles);
  const scopeSet = new Set(subject.scopes ?? []);

  if (cond.rolesAny && cond.rolesAny.length > 0) {
    if (!cond.rolesAny.some((r) => roleSet.has(r))) {
      return { matched: false, reason: 'missing_any_role' };
    }
  }
  if (cond.rolesAll && cond.rolesAll.length > 0) {
    if (!cond.rolesAll.every((r) => roleSet.has(r))) {
      return { matched: false, reason: 'missing_required_roles' };
    }
  }
  if (cond.scopesAll && cond.scopesAll.length > 0) {
    if (!cond.scopesAll.every((s) => scopeSet.has(s))) {
      return { matched: false, reason: 'missing_required_scopes' };
    }
  }
  if (cond.requireSameTenant) {
    if (!subject.tenantId || !resource.tenantId || subject.tenantId !== resource.tenantId) {
      return { matched: false, reason: 'tenant_mismatch' };
    }
  }
  if (cond.requireOwnerOrRoles) {
    const isOwner = Boolean(subject.id && resource.ownerId && subject.id === resource.ownerId);
    const hasBypass = cond.requireOwnerOrRoles.some((r) => roleSet.has(r));
    if (!isOwner && !hasBypass) {
      return { matched: false, reason: 'not_owner_or_privileged_role' };
    }
  }
  if (cond.allowedRegions && cond.allowedRegions.length > 0) {
    const region = environment?.region?.toUpperCase();
    const allowed = cond.allowedRegions.map((r) => r.toUpperCase());
    if (!region || !allowed.includes(region)) {
      return { matched: false, reason: 'region_not_allowed' };
    }
  }
  if (cond.blockedRegions && cond.blockedRegions.length > 0) {
    const region = environment?.region?.toUpperCase();
    const blocked = cond.blockedRegions.map((r) => r.toUpperCase());
    const isBlocked = Boolean(region && blocked.includes(region));
    if (effect === 'deny' ? !isBlocked : isBlocked) {
      return { matched: false, reason: effect === 'deny' ? 'region_not_blocked' : 'region_blocked' };
    }
  }
  if (cond.maxAmountMinor !== undefined) {
    const amount = environment?.amountMinor;
    if (amount === undefined || amount > cond.maxAmountMinor) {
      return { matched: false, reason: 'amount_exceeds_cap' };
    }
  }
  if (cond.requireMfaAboveMinor !== undefined) {
    const amount = environment?.amountMinor ?? 0;
    if (amount > cond.requireMfaAboveMinor && environment?.mfaVerified !== true) {
      return { matched: false, reason: 'mfa_required_for_amount' };
    }
  }
  if (cond.requiredFeatureFlag) {
    if (environment?.featureFlags?.[cond.requiredFeatureFlag] !== true) {
      return { matched: false, reason: 'feature_flag_disabled' };
    }
  }
  if (cond.minQuotaRemaining !== undefined) {
    const quota = environment?.quotaRemaining;
    if (quota === undefined || quota < cond.minQuotaRemaining) {
      return { matched: false, reason: 'insufficient_quota' };
    }
  }
  if (cond.activeWindowUtcHours) {
    const [startHour, endHour] = cond.activeWindowUtcHours;
    if (!environment?.timestampIso) {
      return { matched: false, reason: 'missing_timestamp_for_window' };
    }
    const parsed = new Date(environment.timestampIso);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`Invalid timestampIso: ${environment.timestampIso}`);
    }
    const hour = parsed.getUTCHours();
    const inWindow =
      startHour <= endHour
        ? hour >= startHour && hour <= endHour
        : hour >= startHour || hour <= endHour;
    if (!inWindow) {
      return { matched: false, reason: 'outside_active_utc_window' };
    }
  }
  if (cond.predicate && !cond.predicate(input)) {
    return { matched: false, reason: 'custom_predicate_false' };
  }
  return { matched: true, reason: 'matched' };
}

function combineRules(
  policySet: PolicySet,
  matchedRules: readonly PolicyRule[]
): { effect: DecisionEffect; decidingRule: PolicyRule | null } {
  const defaultEffect = policySet.defaultEffect ?? 'deny';
  if (matchedRules.length === 0) {
    return { effect: defaultEffect, decidingRule: null };
  }
  if (policySet.algorithm === 'first-applicable') {
    const first = matchedRules[0];
    return { effect: first.effect, decidingRule: first };
  }
  if (policySet.algorithm === 'deny-overrides') {
    const denyRule = matchedRules.find((r) => r.effect === 'deny');
    if (denyRule) return { effect: 'deny', decidingRule: denyRule };
    return { effect: 'permit', decidingRule: matchedRules[0] };
  }
  const permitRule = matchedRules.find((r) => r.effect === 'permit');
  if (permitRule) return { effect: 'permit', decidingRule: permitRule };
  return { effect: 'deny', decidingRule: matchedRules[0] };
}

export function createPolicyEvaluator(
  policySet: PolicySet,
  options: PolicyEvaluatorOptions = {}
): PolicyEvaluator {
  validatePolicySet(policySet);
  const frozenSet: Readonly<PolicySet> = Object.freeze({
    ...policySet,
    rules: Object.freeze([...policySet.rules]),
  });
  const orderedRules = [...frozenSet.rules]
    .map((rule, idx) => ({ rule, idx, priority: rule.priority ?? 0 }))
    .sort((a, b) => (b.priority !== a.priority ? b.priority - a.priority : a.idx - b.idx))
    .map((entry) => entry.rule);

  const nowMs = options.nowMs ?? (() => Date.now());
  let seq = 0;

  function evaluate(input: PolicyEvaluationInput): PolicyDecision {
    const startedAt = nowMs();
    seq += 1;
    const decisionId = `${frozenSet.id}:${frozenSet.version}:${input.requestId ?? seq}`;
    const span = options.tracer?.startSpan('policy.evaluate', {
      policySetId: frozenSet.id,
      policyVersion: frozenSet.version,
      action: input.action,
      resourceType: input.resource?.type ?? 'unknown',
    });

    const trace: RuleEvaluationStep[] = [];
    const matchedRules: PolicyRule[] = [];

    try {
      if (!input.subject?.id?.trim() || !input.action?.trim() || !input.resource?.type?.trim()) {
        throw new Error('subject.id, action, and resource.type must be non-empty strings');
      }

      for (const rule of orderedRules) {
        if (!matchesPattern(input.action, rule.actions)) {
          trace.push({ ruleId: rule.id, effect: rule.effect, matched: false, reason: 'action_mismatch' });
          continue;
        }
        if (!matchesPattern(input.resource.type, rule.resourceTypes)) {
          trace.push({ ruleId: rule.id, effect: rule.effect, matched: false, reason: 'resource_mismatch' });
          continue;
        }
        const condResult = evaluateCondition(rule.conditions, rule.effect, input);
        trace.push({
          ruleId: rule.id,
          effect: rule.effect,
          matched: condResult.matched,
          reason: condResult.reason,
        });
        if (condResult.matched) {
          matchedRules.push(rule);
        }
      }

      const { effect, decidingRule } = combineRules(frozenSet, matchedRules);
      const effectiveRules = matchedRules.filter((r) => r.effect === effect);
      const reasonCodes =
        effectiveRules.length > 0
          ? [...new Set(effectiveRules.map((r) => r.reasonCode))]
          : [effect === 'deny' ? 'DEFAULT_DENY_NO_MATCH' : 'NO_APPLICABLE_RULE'];
      const obligations = effectiveRules.flatMap((r) => r.obligations ?? []);
      const durationMs = Math.max(0, nowMs() - startedAt);

      options.metrics?.increment?.('policy.eval.total', {
        policySetId: frozenSet.id,
        effect,
      });
      options.metrics?.observe?.('policy.eval.duration_ms', durationMs, {
        policySetId: frozenSet.id,
      });
      options.logger?.info?.('policy.decision.evaluated', {
        decisionId,
        subjectId: input.subject.id,
        action: input.action,
        resourceType: input.resource.type,
        effect,
        decidingRuleId: decidingRule?.id ?? null,
        reasonCodes,
        durationMs,
      });
      span?.setAttribute?.('effect', effect);

      return Object.freeze({
        decisionId,
        effect,
        allowed: effect === 'permit',
        policySetId: frozenSet.id,
        policyVersion: frozenSet.version,
        algorithm: frozenSet.algorithm,
        matchedRuleIds: Object.freeze(matchedRules.map((r) => r.id)),
        decidingRuleId: decidingRule?.id ?? null,
        reasonCodes: Object.freeze(reasonCodes),
        obligations: Object.freeze(obligations),
        trace: Object.freeze(trace),
        durationMs,
      });
    } catch (err) {
      const durationMs = Math.max(0, nowMs() - startedAt);
      const errorMessage = err instanceof Error ? err.message : String(err);
      options.metrics?.increment?.('policy.eval.indeterminate', { policySetId: frozenSet.id });
      options.logger?.error?.('policy.decision.indeterminate', {
        decisionId,
        error: errorMessage,
      });
      span?.recordException?.(err);

      return Object.freeze({
        decisionId,
        effect: 'indeterminate',
        allowed: false,
        policySetId: frozenSet.id,
        policyVersion: frozenSet.version,
        algorithm: frozenSet.algorithm,
        matchedRuleIds: Object.freeze([]),
        decidingRuleId: null,
        reasonCodes: Object.freeze(['EVALUATION_ERROR']),
        obligations: Object.freeze([]),
        trace: Object.freeze(trace),
        durationMs,
        errorMessage,
      });
    } finally {
      span?.end();
    }
  }

  return Object.freeze({
    evaluate,
    withPolicySet: (nextSet: PolicySet) => createPolicyEvaluator(nextSet, options),
    policySet: frozenSet,
  });
}
