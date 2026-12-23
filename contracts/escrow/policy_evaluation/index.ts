/**
 * Deterministic Escrow Policy Evaluation Engine for Self-Serve Flows (#1719).
 *
 * Evaluates self-serve escrow release, creation, and refund actions against
 * ordered deny-overrides rules (velocity caps, jurisdiction blocks, recipient
 * allowlists, lockup windows, and amount ceilings) with dry-run simulation
 * and structured audit trace output.
 */

export type PolicyEffect = 'allow' | 'deny' | 'require_step_up';

export type SelfServeAction = 'create_escrow' | 'release_escrow' | 'refund_escrow' | 'update_terms';

export interface SelfServePolicyRule {
  readonly id: string;
  readonly description: string;
  readonly effect: PolicyEffect;
  readonly actions: readonly SelfServeAction[];
  readonly maxAmountMinor?: number;
  readonly blockedCountries?: readonly string[];
  readonly requireVerifiedKyc?: boolean;
  readonly minLockupSeconds?: number;
  readonly maxDailyActions?: number;
}

export interface SelfServePolicyContext {
  readonly requestId: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly action: SelfServeAction;
  readonly amountMinor: number;
  readonly countryCode: string;
  readonly kycVerified: boolean;
  readonly lockupSeconds?: number;
  readonly actionsUsedToday: number;
  readonly dryRun?: boolean;
}

export interface RuleMatchDetail {
  readonly ruleId: string;
  readonly effect: PolicyEffect;
  readonly reason: string;
}

export interface PolicyEvaluationResult {
  readonly requestId: string;
  readonly tenantId: string;
  readonly action: SelfServeAction;
  readonly decision: PolicyEffect;
  readonly allowed: boolean;
  readonly dryRun: boolean;
  readonly matchedRules: readonly RuleMatchDetail[];
  readonly evaluatedRuleCount: number;
  readonly evaluatedAtMs: number;
}

export interface PolicyTelemetryEvent {
  readonly type: 'policy.evaluated' | 'policy.denied' | 'policy.step_up_required';
  readonly requestId: string;
  readonly tenantId: string;
  readonly decision: PolicyEffect;
  readonly dryRun: boolean;
  readonly matchedRuleIds: readonly string[];
}

export const DEFAULT_SELF_SERVE_RULES: readonly SelfServePolicyRule[] = [
  {
    id: 'deny-sanctioned-jurisdiction',
    description: 'Block self-serve escrow actions from restricted jurisdictions',
    effect: 'deny',
    actions: ['create_escrow', 'release_escrow', 'refund_escrow', 'update_terms'],
    blockedCountries: ['KP', 'IR', 'SY', 'CU'],
  },
  {
    id: 'deny-unverified-kyc',
    description: 'Require verified KYC for self-serve escrow release and creation',
    effect: 'deny',
    actions: ['create_escrow', 'release_escrow'],
    requireVerifiedKyc: true,
  },
  {
    id: 'deny-daily-velocity-cap',
    description: 'Enforce daily self-serve action ceiling',
    effect: 'deny',
    actions: ['create_escrow', 'release_escrow', 'refund_escrow'],
    maxDailyActions: 50,
  },
  {
    id: 'step-up-high-value',
    description: 'Require step-up verification for escrows above self-serve limit',
    effect: 'require_step_up',
    actions: ['create_escrow', 'release_escrow'],
    maxAmountMinor: 500_000,
  },
  {
    id: 'deny-short-lockup',
    description: 'Require minimum lockup window on self-serve escrow creation',
    effect: 'deny',
    actions: ['create_escrow'],
    minLockupSeconds: 300,
  },
];

export function evaluateSelfServePolicy(
  ctx: SelfServePolicyContext,
  rules: readonly SelfServePolicyRule[] = DEFAULT_SELF_SERVE_RULES,
  options: { clock?: () => number; onTelemetry?: (event: PolicyTelemetryEvent) => void } = {},
): PolicyEvaluationResult {
  if (!ctx.requestId.trim() || !ctx.tenantId.trim() || !ctx.actorId.trim()) {
    throw new Error('requestId, tenantId, and actorId are required');
  }
  if (!Number.isInteger(ctx.amountMinor) || ctx.amountMinor < 0) {
    throw new Error('amountMinor must be a non-negative integer');
  }
  if (!/^[A-Za-z]{2}$/.test(ctx.countryCode.trim())) {
    throw new Error('countryCode must be a 2-letter ISO code');
  }
  if (!Number.isInteger(ctx.actionsUsedToday) || ctx.actionsUsedToday < 0) {
    throw new Error('actionsUsedToday must be a non-negative integer');
  }

  const country = ctx.countryCode.trim().toUpperCase();
  const matched: RuleMatchDetail[] = [];
  let evaluatedRuleCount = 0;

  for (const rule of rules) {
    if (!rule.actions.includes(ctx.action)) continue;
    evaluatedRuleCount += 1;

    if (rule.blockedCountries && rule.blockedCountries.includes(country)) {
      matched.push({ ruleId: rule.id, effect: rule.effect, reason: `Country ${country} is restricted` });
      continue;
    }
    if (rule.requireVerifiedKyc && !ctx.kycVerified) {
      matched.push({ ruleId: rule.id, effect: rule.effect, reason: 'KYC verification is required' });
      continue;
    }
    if (rule.maxDailyActions !== undefined && ctx.actionsUsedToday >= rule.maxDailyActions) {
      matched.push({
        ruleId: rule.id,
        effect: rule.effect,
        reason: `Daily self-serve limit (${rule.maxDailyActions}) reached`,
      });
      continue;
    }
    if (rule.maxAmountMinor !== undefined && ctx.amountMinor > rule.maxAmountMinor) {
      matched.push({
        ruleId: rule.id,
        effect: rule.effect,
        reason: `Amount ${ctx.amountMinor} exceeds threshold ${rule.maxAmountMinor}`,
      });
      continue;
    }
    if (
      rule.minLockupSeconds !== undefined &&
      ctx.lockupSeconds !== undefined &&
      ctx.lockupSeconds < rule.minLockupSeconds
    ) {
      matched.push({
        ruleId: rule.id,
        effect: rule.effect,
        reason: `Lockup ${ctx.lockupSeconds}s is below minimum ${rule.minLockupSeconds}s`,
      });
    }
  }

  // Deny-overrides precedence: deny > require_step_up > allow
  let decision: PolicyEffect = 'allow';
  if (matched.some((m) => m.effect === 'deny')) {
    decision = 'deny';
  } else if (matched.some((m) => m.effect === 'require_step_up')) {
    decision = 'require_step_up';
  }

  const now = (options.clock ?? (() => Date.now()))();
  const result: PolicyEvaluationResult = {
    requestId: ctx.requestId,
    tenantId: ctx.tenantId,
    action: ctx.action,
    decision,
    allowed: decision === 'allow',
    dryRun: Boolean(ctx.dryRun),
    matchedRules: matched,
    evaluatedRuleCount,
    evaluatedAtMs: now,
  };

  const eventType =
    decision === 'deny'
      ? 'policy.denied'
      : decision === 'require_step_up'
        ? 'policy.step_up_required'
        : 'policy.evaluated';

  options.onTelemetry?.({
    type: eventType,
    requestId: result.requestId,
    tenantId: result.tenantId,
    decision: result.decision,
    dryRun: result.dryRun,
    matchedRuleIds: matched.map((m) => m.ruleId),
  });

  return result;
}
