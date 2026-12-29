/**
 * Self-serve escrow policy evaluation (#1719).
 *
 * Extends the shared policy evaluator (`packages/agent-sdk/policy_evaluation`)
 * and base escrow release gate (`contracts/escrow/policy_evaluation.ts`) with
 * self-serve tier baselines, tenant custom policy composition, actionable
 * remediation hints, bounded batch preflight evaluation, and structured
 * observability hooks (logs, counters, and trace correlation).
 */

import {
  MAX_POLICY_RULES,
  PolicyEvaluationError,
  evaluatePolicy,
  validatePolicy,
  type PolicyDecision,
  type PolicyDocument,
  type PolicyHistoryEntry,
  type PolicyIntent,
  type PolicyRule,
  type PolicyViolation,
} from '../../../packages/agent-sdk/policy_evaluation/index';
import {
  RELEASABLE_ESCROW_STATUSES,
  createEscrowPolicyEvents,
  evaluateEscrowRelease,
  type EscrowPolicyDecision,
  type EscrowPolicyEvent,
  type EscrowPolicyEventName,
  type EscrowPolicyEvents,
  type EscrowRecord,
  type EscrowStatus,
  type EvaluateEscrowReleaseOptions,
} from '../policy_evaluation';

export {
  RELEASABLE_ESCROW_STATUSES,
  createEscrowPolicyEvents,
  evaluateEscrowRelease,
  type EscrowPolicyDecision,
  type EscrowPolicyEvent,
  type EscrowPolicyEventName,
  type EscrowPolicyEvents,
  type EscrowRecord,
  type EscrowStatus,
  type EvaluateEscrowReleaseOptions,
};

export type SelfServeTier = 'sandbox' | 'starter' | 'growth' | 'enterprise';

export const SELF_SERVE_TIERS: readonly SelfServeTier[] = [
  'sandbox',
  'starter',
  'growth',
  'enterprise',
] as const;

export const MAX_SELF_SERVE_BATCH_SIZE = 50;

export type RemediationAction =
  | 'REDUCE_AMOUNT'
  | 'INCREASE_AMOUNT'
  | 'USE_ALLOWED_CURRENCY'
  | 'ALLOWLIST_DESTINATION'
  | 'WAIT_FOR_TIME_WINDOW'
  | 'WAIT_FOR_VELOCITY_WINDOW'
  | 'RENEW_ESCROW'
  | 'FUND_OR_CHECK_ESCROW_STATUS'
  | 'FIX_ESCROW_BINDING'
  | 'UPGRADE_TIER';

export interface RemediationHint {
  violationCode: string;
  ruleId: string;
  action: RemediationAction;
  summary: string;
}

export interface SelfServeTierDefaults {
  tier: SelfServeTier;
  maxAmountMinor: string;
  minAmountMinor: string;
  allowedCurrencies: readonly string[];
  velocityMaxCount: number;
  velocityWindowSeconds: number;
}

export const SELF_SERVE_TIER_DEFAULTS: Readonly<Record<SelfServeTier, SelfServeTierDefaults>> = {
  sandbox: {
    tier: 'sandbox',
    maxAmountMinor: '10000', // 100.00 in minor units
    minAmountMinor: '100',
    allowedCurrencies: ['USD', 'EUR'],
    velocityMaxCount: 5,
    velocityWindowSeconds: 60,
  },
  starter: {
    tier: 'starter',
    maxAmountMinor: '250000', // 2,500.00
    minAmountMinor: '100',
    allowedCurrencies: ['USD', 'EUR', 'GBP'],
    velocityMaxCount: 20,
    velocityWindowSeconds: 60,
  },
  growth: {
    tier: 'growth',
    maxAmountMinor: '2500000', // 25,000.00
    minAmountMinor: '100',
    allowedCurrencies: ['USD', 'EUR', 'GBP', 'CAD', 'AUD'],
    velocityMaxCount: 60,
    velocityWindowSeconds: 60,
  },
  enterprise: {
    tier: 'enterprise',
    maxAmountMinor: '50000000', // 500,000.00
    minAmountMinor: '1',
    allowedCurrencies: ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CHF', 'SGD'],
    velocityMaxCount: 250,
    velocityWindowSeconds: 60,
  },
};

export interface SelfServePolicyBuilderOptions {
  tier: SelfServeTier;
  version?: number;
  allowedDestinations?: readonly string[];
  customRules?: readonly PolicyRule[];
}

export type SelfServeEscrowEventName =
  | 'self_serve_escrow_policy.allowed'
  | 'self_serve_escrow_policy.denied'
  | 'self_serve_escrow_policy.invalid'
  | 'self_serve_escrow_policy.batch_completed';

export interface SelfServeEscrowEvent {
  name: SelfServeEscrowEventName;
  tenantId?: string;
  flowId?: string;
  escrowId?: string;
  tier?: SelfServeTier;
  dryRun?: boolean;
  traceId?: string;
  reason?: string;
  violationCount?: number;
  durationMs?: number;
  batchSize?: number;
  allowedCount?: number;
  deniedCount?: number;
  invalidCount?: number;
}

export interface SelfServeEscrowTelemetry {
  emit(event: SelfServeEscrowEvent): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createSelfServeEscrowTelemetry(
  write: (line: string) => void = (line) => console.info(line),
): SelfServeEscrowTelemetry {
  const counters = new Map<string, number>();

  return {
    emit(event) {
      const key = event.reason ? `${event.name}.${event.reason}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(
          JSON.stringify({
            service: 'self-serve-escrow-policy',
            event: name,
            ...fields,
          }),
        );
      } catch {
        // Observability sinks must never interrupt policy evaluation.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

export interface SelfServeEscrowRequest {
  tenantId: string;
  flowId: string;
  tier: SelfServeTier;
  escrow: EscrowRecord;
  intent: PolicyIntent;
  nowSeconds: number;
  customPolicy?: PolicyDocument;
  history?: readonly PolicyHistoryEntry[];
  dryRun?: boolean;
  traceId?: string;
}

export interface SelfServeEscrowDecision extends EscrowPolicyDecision {
  tenantId: string;
  flowId: string;
  tier: SelfServeTier;
  dryRun: boolean;
  traceId?: string;
  tierViolations: PolicyViolation[];
  customViolations: PolicyViolation[];
  remediationHints: RemediationHint[];
  evaluatedCustomPolicyVersion?: number;
}

export interface SelfServeBatchItemResult {
  index: number;
  flowId: string;
  ok: boolean;
  decision?: SelfServeEscrowDecision;
  error?: {
    code: string;
    message: string;
  };
}

export interface SelfServeBatchSummary {
  total: number;
  allowed: number;
  denied: number;
  invalid: number;
  results: SelfServeBatchItemResult[];
}

export class SelfServePolicyEvaluationError extends Error {
  readonly code:
    | 'INVALID_TENANT_ID'
    | 'INVALID_FLOW_ID'
    | 'INVALID_TIER'
    | 'BATCH_TOO_LARGE'
    | 'INVALID_POLICY'
    | 'INVALID_INTENT'
    | 'INVALID_ESCROW';

  constructor(code: SelfServePolicyEvaluationError['code'], message: string) {
    super(message);
    this.name = 'SelfServePolicyEvaluationError';
    this.code = code;
  }
}

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function assertTier(tier: unknown): SelfServeTier {
  if (typeof tier !== 'string' || !(tier in SELF_SERVE_TIER_DEFAULTS)) {
    throw new SelfServePolicyEvaluationError('INVALID_TIER', `unsupported self-serve tier: ${String(tier)}`);
  }
  return tier as SelfServeTier;
}

/**
 * Build a validated baseline PolicyDocument for a self-serve tier.
 * Fails closed via `validatePolicy` if any custom override is malformed or
 * exceeds the global rule limit.
 */
export function buildSelfServeTierPolicy(options: SelfServePolicyBuilderOptions): PolicyDocument {
  const tier = assertTier(options.tier);
  const defaults = SELF_SERVE_TIER_DEFAULTS[tier];
  const version = options.version ?? 1;

  const rules: PolicyRule[] = [
    {
      id: `tier.${tier}.max_amount`,
      kind: 'max_amount',
      amountMinor: defaults.maxAmountMinor,
    },
    {
      id: `tier.${tier}.min_amount`,
      kind: 'min_amount',
      amountMinor: defaults.minAmountMinor,
    },
    {
      id: `tier.${tier}.allowed_currencies`,
      kind: 'allowed_currencies',
      currencies: [...defaults.allowedCurrencies],
    },
    {
      id: `tier.${tier}.velocity`,
      kind: 'velocity',
      maxCount: defaults.velocityMaxCount,
      windowSeconds: defaults.velocityWindowSeconds,
    },
  ];

  if (options.allowedDestinations && options.allowedDestinations.length > 0) {
    rules.push({
      id: `tier.${tier}.allowed_destinations`,
      kind: 'allowed_destinations',
      destinations: [...options.allowedDestinations],
    });
  }

  if (options.customRules && options.customRules.length > 0) {
    rules.push(...options.customRules);
  }

  if (rules.length > MAX_POLICY_RULES) {
    throw new SelfServePolicyEvaluationError(
      'INVALID_POLICY',
      `self-serve policy exceeds maximum of ${MAX_POLICY_RULES} rules`,
    );
  }

  try {
    return validatePolicy({ version, rules });
  } catch (err) {
    if (err instanceof PolicyEvaluationError) {
      throw new SelfServePolicyEvaluationError('INVALID_POLICY', err.message);
    }
    throw err;
  }
}

/**
 * Translate raw policy and escrow binding violations into actionable
 * self-serve remediation hints for developer portals and API callers.
 */
export function buildRemediationHints(
  violations: readonly PolicyViolation[],
  tier: SelfServeTier,
): RemediationHint[] {
  const hints: RemediationHint[] = [];
  const seen = new Set<string>();

  for (const violation of violations) {
    let action: RemediationAction;
    let summary: string;

    switch (violation.code) {
      case 'AMOUNT_TOO_HIGH':
        if (violation.ruleId.startsWith(`tier.${tier}.`) && tier !== 'enterprise') {
          action = 'UPGRADE_TIER';
          summary = `Reduce payment amount below the ${tier} tier cap or upgrade your self-serve tier.`;
        } else {
          action = 'REDUCE_AMOUNT';
          summary = 'Reduce payment amount to stay within the configured policy maximum.';
        }
        break;
      case 'AMOUNT_TOO_LOW':
        action = 'INCREASE_AMOUNT';
        summary = 'Increase payment amount to meet the configured minimum threshold.';
        break;
      case 'CURRENCY_NOT_ALLOWED':
        action = 'USE_ALLOWED_CURRENCY';
        summary = 'Use one of the currencies permitted by your tier and tenant policy.';
        break;
      case 'DESTINATION_NOT_ALLOWED':
        action = 'ALLOWLIST_DESTINATION';
        summary = 'Add the recipient destination to your self-serve allowlist before releasing escrow.';
        break;
      case 'NOT_YET_VALID':
      case 'EXPIRED':
        action = 'WAIT_FOR_TIME_WINDOW';
        summary = 'Submit or reschedule the payment within the policy active time window.';
        break;
      case 'VELOCITY_EXCEEDED':
        action = 'WAIT_FOR_VELOCITY_WINDOW';
        summary = 'Wait for the rate-limit window to reset or upgrade your self-serve velocity quota.';
        break;
      case 'ESCROW_EXPIRED':
        action = 'RENEW_ESCROW';
        summary = 'Escrow deadline has passed; create or fund a fresh escrow before retrying.';
        break;
      case 'ESCROW_NOT_RELEASABLE':
        action = 'FUND_OR_CHECK_ESCROW_STATUS';
        summary = 'Ensure the escrow is funded (or in resolvable dispute) prior to release.';
        break;
      case 'RECIPIENT_MISMATCH':
      case 'AMOUNT_MISMATCH':
      case 'CURRENCY_MISMATCH':
      default:
        action = 'FIX_ESCROW_BINDING';
        summary = 'Align payment intent recipient, amount, and currency with the funded escrow record.';
        break;
    }

    const dedupeKey = `${violation.ruleId}:${violation.code}:${action}`;
    if (!seen.has(dedupeKey)) {
      seen.add(dedupeKey);
      hints.push({
        violationCode: violation.code,
        ruleId: violation.ruleId,
        action,
        summary,
      });
    }
  }

  return hints;
}

export interface EvaluateSelfServeEscrowOptions {
  telemetry?: SelfServeEscrowTelemetry;
  escrowEvents?: EscrowPolicyEvents;
  clockMs?: () => number;
}

/**
 * Evaluate a single self-serve escrow release flow against:
 * 1. Escrow binding & lifecycle checks (`evaluateEscrowRelease`),
 * 2. The tenant's self-serve tier baseline policy, and
 * 3. Any optional tenant custom policy document.
 *
 * Every violation across all layers is collected without short-circuiting so
 * self-serve users receive complete, actionable feedback in one pass.
 */
export function evaluateSelfServeEscrowFlow(
  request: SelfServeEscrowRequest,
  options: EvaluateSelfServeEscrowOptions = {},
): SelfServeEscrowDecision {
  const telemetry = options.telemetry ?? createSelfServeEscrowTelemetry();
  const escrowEvents = options.escrowEvents ?? createEscrowPolicyEvents(() => {});
  const clockMs = options.clockMs ?? (() => Date.now());
  const startedAt = clockMs();
  const dryRun = Boolean(request.dryRun);

  if (typeof request.tenantId !== 'string' || !IDENTIFIER.test(request.tenantId)) {
    telemetry.emit({
      name: 'self_serve_escrow_policy.invalid',
      flowId: typeof request.flowId === 'string' ? request.flowId : undefined,
      traceId: request.traceId,
      dryRun,
      reason: 'invalid_tenant_id',
    });
    throw new SelfServePolicyEvaluationError('INVALID_TENANT_ID', 'tenantId must be a valid identifier');
  }

  if (typeof request.flowId !== 'string' || !IDENTIFIER.test(request.flowId)) {
    telemetry.emit({
      name: 'self_serve_escrow_policy.invalid',
      tenantId: request.tenantId,
      traceId: request.traceId,
      dryRun,
      reason: 'invalid_flow_id',
    });
    throw new SelfServePolicyEvaluationError('INVALID_FLOW_ID', 'flowId must be a valid identifier');
  }

  let tier: SelfServeTier;
  try {
    tier = assertTier(request.tier);
  } catch (err) {
    telemetry.emit({
      name: 'self_serve_escrow_policy.invalid',
      tenantId: request.tenantId,
      flowId: request.flowId,
      traceId: request.traceId,
      dryRun,
      reason: 'invalid_tier',
    });
    throw err;
  }

  const tierPolicy = buildSelfServeTierPolicy({ tier });

  let baseDecision: EscrowPolicyDecision;
  try {
    baseDecision = evaluateEscrowRelease(request.escrow, tierPolicy, request.intent, {
      nowSeconds: request.nowSeconds,
      history: request.history,
      events: escrowEvents,
    });
  } catch (err) {
    const reason =
      err instanceof PolicyEvaluationError
        ? err.code.toLowerCase()
        : 'invalid_escrow';
    telemetry.emit({
      name: 'self_serve_escrow_policy.invalid',
      tenantId: request.tenantId,
      flowId: request.flowId,
      tier,
      traceId: request.traceId,
      dryRun,
      reason,
    });
    if (err instanceof PolicyEvaluationError) {
      throw new SelfServePolicyEvaluationError(err.code, err.message);
    }
    throw new SelfServePolicyEvaluationError(
      'INVALID_ESCROW',
      err instanceof Error ? err.message : 'escrow evaluation failed',
    );
  }

  const tierViolations = baseDecision.violations.filter(
    (v) => !baseDecision.bindingViolations.some((bv) => bv.ruleId === v.ruleId && bv.code === v.code),
  );

  let customViolations: PolicyViolation[] = [];
  let customCheckedRules = 0;
  let evaluatedCustomPolicyVersion: number | undefined;

  if (request.customPolicy !== undefined) {
    try {
      const customDecision: PolicyDecision = evaluatePolicy(request.customPolicy, request.intent, {
        nowSeconds: request.nowSeconds,
        history: request.history,
      });
      customViolations = customDecision.violations;
      customCheckedRules = customDecision.checkedRules;
      evaluatedCustomPolicyVersion = customDecision.policyVersion;
    } catch (err) {
      telemetry.emit({
        name: 'self_serve_escrow_policy.invalid',
        tenantId: request.tenantId,
        flowId: request.flowId,
        escrowId: request.escrow.escrowId,
        tier,
        traceId: request.traceId,
        dryRun,
        reason: 'invalid_custom_policy',
      });
      if (err instanceof PolicyEvaluationError) {
        throw new SelfServePolicyEvaluationError(err.code, err.message);
      }
      throw err;
    }
  }

  const combinedViolations: PolicyViolation[] = [
    ...baseDecision.bindingViolations,
    ...tierViolations,
    ...customViolations,
  ];
  const releaseAllowed = combinedViolations.length === 0;
  const remediationHints = buildRemediationHints(combinedViolations, tier);
  const durationMs = Math.max(0, clockMs() - startedAt);

  telemetry.emit({
    name: releaseAllowed ? 'self_serve_escrow_policy.allowed' : 'self_serve_escrow_policy.denied',
    tenantId: request.tenantId,
    flowId: request.flowId,
    escrowId: baseDecision.escrowId,
    tier,
    dryRun,
    traceId: request.traceId,
    violationCount: combinedViolations.length,
    durationMs,
  });

  return {
    ...baseDecision,
    allowed: releaseAllowed,
    releaseAllowed,
    checkedRules: baseDecision.checkedRules + customCheckedRules,
    violations: combinedViolations,
    tenantId: request.tenantId,
    flowId: request.flowId,
    tier,
    dryRun,
    ...(request.traceId !== undefined ? { traceId: request.traceId } : {}),
    tierViolations,
    customViolations,
    remediationHints,
    ...(evaluatedCustomPolicyVersion !== undefined ? { evaluatedCustomPolicyVersion } : {}),
  };
}

/**
 * Evaluate a bounded batch of self-serve escrow flows with per-item fault
 * isolation so one malformed item never aborts valid items in the batch.
 */
export function evaluateSelfServeEscrowBatch(
  requests: readonly SelfServeEscrowRequest[],
  options: EvaluateSelfServeEscrowOptions = {},
): SelfServeBatchSummary {
  if (!Array.isArray(requests)) {
    throw new SelfServePolicyEvaluationError('INVALID_INTENT', 'requests must be an array');
  }
  if (requests.length > MAX_SELF_SERVE_BATCH_SIZE) {
    throw new SelfServePolicyEvaluationError(
      'BATCH_TOO_LARGE',
      `batch size ${requests.length} exceeds maximum of ${MAX_SELF_SERVE_BATCH_SIZE}`,
    );
  }

  const telemetry = options.telemetry ?? createSelfServeEscrowTelemetry();
  const results: SelfServeBatchItemResult[] = [];
  let allowed = 0;
  let denied = 0;
  let invalid = 0;

  for (let i = 0; i < requests.length; i += 1) {
    const req = requests[i];
    const flowId = typeof req?.flowId === 'string' ? req.flowId : `item_${i}`;
    try {
      const decision = evaluateSelfServeEscrowFlow(req, { ...options, telemetry });
      if (decision.releaseAllowed) {
        allowed += 1;
      } else {
        denied += 1;
      }
      results.push({ index: i, flowId, ok: true, decision });
    } catch (err) {
      invalid += 1;
      const code =
        err instanceof SelfServePolicyEvaluationError || err instanceof PolicyEvaluationError
          ? err.code
          : 'EVALUATION_ERROR';
      const message = err instanceof Error ? err.message : String(err);
      results.push({ index: i, flowId, ok: false, error: { code, message } });
    }
  }

  telemetry.emit({
    name: 'self_serve_escrow_policy.batch_completed',
    batchSize: requests.length,
    allowedCount: allowed,
    deniedCount: denied,
    invalidCount: invalid,
  });

  return {
    total: requests.length,
    allowed,
    denied,
    invalid,
    results,
  };
}
