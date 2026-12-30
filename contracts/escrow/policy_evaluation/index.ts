/**
 * Self-serve policy evaluation contract module (#1719).
 *
 * Builds directly on the shared policy evaluator (`packages/agent-sdk/policy_evaluation`)
 * and the escrow release gate (`contracts/escrow/policy_evaluation.ts`) without
 * duplicating rule evaluation logic. Adds self-serve tenant profiles, tier-bounded
 * guardrails (single-tx caps, 24h rolling volume/count caps, currency allowlists,
 * destination verification, escrow binding requirements), step-up review thresholds,
 * actionable self-serve remediation hints, deterministic audit fingerprints, and
 * batch dry-run simulation for self-serve policy editors.
 *
 * Dependency-free: uses only plain data, bigint arithmetic, and explicit clocks.
 * Fails closed on malformed policies, tenant profiles, or evaluation requests.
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
  type PolicyViolation,
} from '../../../packages/agent-sdk/policy_evaluation/index.js';
import {
  evaluateEscrowRelease,
  type EscrowPolicyDecision,
  type EscrowPolicyEvents,
  type EscrowRecord,
} from '../policy_evaluation.js';

export type {
  EscrowPolicyDecision,
  EscrowPolicyEvents,
  EscrowRecord,
  PolicyDecision,
  PolicyDocument,
  PolicyHistoryEntry,
  PolicyIntent,
  PolicyViolation,
};
export { PolicyEvaluationError, evaluateEscrowRelease, evaluatePolicy, validatePolicy };

export const SELF_SERVE_POLICY_CONTRACT_VERSION = 1 as const;
export const ROLLING_DAY_SECONDS = 86_400;

export type SelfServeTier = 'sandbox' | 'starter' | 'growth' | 'enterprise';

export type SelfServeFlowKind =
  | 'checkout'
  | 'escrow_create'
  | 'escrow_release'
  | 'payout'
  | 'subscription_charge';

export type SelfServeOutcome = 'allow' | 'require_review' | 'deny';

export const SELF_SERVE_TIERS: readonly SelfServeTier[] = [
  'sandbox',
  'starter',
  'growth',
  'enterprise',
];

export const SELF_SERVE_FLOW_KINDS: readonly SelfServeFlowKind[] = [
  'checkout',
  'escrow_create',
  'escrow_release',
  'payout',
  'subscription_charge',
];

export interface SelfServeGuardrails {
  readonly maxSingleAmountMinor: bigint;
  readonly maxDailyVolumeMinor: bigint;
  readonly maxDailyCount: number;
  readonly allowedCurrencies: readonly string[];
  readonly requireEscrowBinding: boolean;
  readonly requireVerifiedDestination: boolean;
  readonly allowCustomPolicies: boolean;
  readonly maxPolicyRules: number;
  /** Amounts strictly above this threshold (with zero hard violations) require step-up review. */
  readonly manualReviewThresholdMinor: bigint | null;
}

export type SelfServeGuardrailOverrides = {
  readonly maxSingleAmountMinor?: bigint | string;
  readonly maxDailyVolumeMinor?: bigint | string;
  readonly maxDailyCount?: number;
  readonly allowedCurrencies?: readonly string[];
  readonly requireEscrowBinding?: boolean;
  readonly requireVerifiedDestination?: boolean;
  readonly allowCustomPolicies?: boolean;
  readonly maxPolicyRules?: number;
  readonly manualReviewThresholdMinor?: bigint | string | null;
};

export const DEFAULT_SELF_SERVE_TIER_GUARDRAILS: Readonly<Record<SelfServeTier, SelfServeGuardrails>> = {
  sandbox: {
    maxSingleAmountMinor: 50_000n, // $500.00
    maxDailyVolumeMinor: 200_000n, // $2,000.00
    maxDailyCount: 25,
    allowedCurrencies: ['USD', 'EUR', 'XLM'],
    requireEscrowBinding: false,
    requireVerifiedDestination: false,
    allowCustomPolicies: true,
    maxPolicyRules: 16,
    manualReviewThresholdMinor: 25_000n,
  },
  starter: {
    maxSingleAmountMinor: 500_000n, // $5,000.00
    maxDailyVolumeMinor: 2_500_000n, // $25,000.00
    maxDailyCount: 200,
    allowedCurrencies: ['USD', 'EUR', 'GBP', 'XLM'],
    requireEscrowBinding: false,
    requireVerifiedDestination: true,
    allowCustomPolicies: true,
    maxPolicyRules: 32,
    manualReviewThresholdMinor: 250_000n,
  },
  growth: {
    maxSingleAmountMinor: 5_000_000n, // $50,000.00
    maxDailyVolumeMinor: 25_000_000n, // $250,000.00
    maxDailyCount: 2_000,
    allowedCurrencies: ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'XLM'],
    requireEscrowBinding: false,
    requireVerifiedDestination: true,
    allowCustomPolicies: true,
    maxPolicyRules: 48,
    manualReviewThresholdMinor: 2_500_000n,
  },
  enterprise: {
    maxSingleAmountMinor: 100_000_000n, // $1,000,000.00
    maxDailyVolumeMinor: 500_000_000n, // $5,000,000.00
    maxDailyCount: 50_000,
    allowedCurrencies: ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'JPY', 'CHF', 'SGD', 'XLM'],
    requireEscrowBinding: false,
    requireVerifiedDestination: false,
    allowCustomPolicies: true,
    maxPolicyRules: MAX_POLICY_RULES,
    manualReviewThresholdMinor: null,
  },
};

export interface SelfServeTenantPolicy {
  readonly tenantId: string;
  readonly tier: SelfServeTier;
  readonly enabled: boolean;
  readonly suspendedReason?: string;
  readonly policy: PolicyDocument;
  readonly verifiedDestinations?: readonly string[];
  readonly allowedFlows?: readonly SelfServeFlowKind[];
  readonly overrideGuardrails?: SelfServeGuardrailOverrides;
  readonly updatedAt: number;
}

export interface SelfServeHistoryEntry extends PolicyHistoryEntry {
  readonly amountMinor?: bigint | string;
  readonly currency?: string;
  readonly flow?: SelfServeFlowKind;
}

export interface SelfServeEvaluationRequest {
  readonly requestId: string;
  readonly flow: SelfServeFlowKind;
  readonly intent: PolicyIntent;
  readonly nowSeconds: number;
  readonly escrow?: EscrowRecord;
  readonly history?: readonly SelfServeHistoryEntry[];
  readonly dryRun?: boolean;
  readonly traceId?: string;
}

export interface SelfServeRemediationHint {
  readonly code: string;
  readonly action: string;
  readonly selfServeResolvable: boolean;
}

export interface SelfServePolicyDecision {
  readonly contractVersion: typeof SELF_SERVE_POLICY_CONTRACT_VERSION;
  readonly requestId: string;
  readonly tenantId: string;
  readonly tier: SelfServeTier;
  readonly flow: SelfServeFlowKind;
  readonly paymentId: string;
  readonly policyVersion: number;
  readonly evaluatedAt: number;
  readonly outcome: SelfServeOutcome;
  readonly allowed: boolean;
  readonly requiresReview: boolean;
  readonly reviewReason?: string;
  readonly dryRun: boolean;
  readonly checkedRules: number;
  readonly guardrailViolations: PolicyViolation[];
  readonly bindingViolations: PolicyViolation[];
  readonly policyViolations: PolicyViolation[];
  readonly violations: PolicyViolation[];
  readonly remediationHints: SelfServeRemediationHint[];
  readonly dailyUsage: {
    readonly countBefore: number;
    readonly volumeMinorBefore: string;
    readonly volumeMinorAfter: string;
  };
  readonly auditFingerprint: string;
}

export interface SelfServeSimulationSummary {
  readonly tenantId: string;
  readonly policyVersion: number;
  readonly total: number;
  readonly allowed: number;
  readonly requireReview: number;
  readonly denied: number;
  readonly decisions: SelfServePolicyDecision[];
}

export type SelfServePolicyErrorCode =
  | 'INVALID_TENANT_POLICY'
  | 'INVALID_REQUEST'
  | 'POLICY_CONFLICT';

export class SelfServePolicyError extends Error {
  readonly code: SelfServePolicyErrorCode;

  constructor(code: SelfServePolicyErrorCode, message: string) {
    super(message);
    this.name = 'SelfServePolicyError';
    this.code = code;
  }
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const UINT_PATTERN = /^(0|[1-9][0-9]{0,37})$/;
const TIER_SET = new Set<string>(SELF_SERVE_TIERS);
const FLOW_SET = new Set<string>(SELF_SERVE_FLOW_KINDS);

function parseMinor(value: unknown, field: string, code: SelfServePolicyErrorCode): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new SelfServePolicyError(code, `${field} must not be negative`);
    return value;
  }
  if (typeof value === 'string' && UINT_PATTERN.test(value)) {
    return BigInt(value);
  }
  throw new SelfServePolicyError(code, `${field} must be a non-negative integer in minor units`);
}

function resolveGuardrails(
  tier: SelfServeTier,
  overrides?: SelfServeGuardrailOverrides,
): SelfServeGuardrails {
  const base = DEFAULT_SELF_SERVE_TIER_GUARDRAILS[tier];
  if (!overrides) return base;

  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new SelfServePolicyError('INVALID_TENANT_POLICY', 'overrideGuardrails must be an object');
  }

  const maxSingleAmountMinor =
    overrides.maxSingleAmountMinor !== undefined
      ? parseMinor(overrides.maxSingleAmountMinor, 'overrideGuardrails.maxSingleAmountMinor', 'INVALID_TENANT_POLICY')
      : base.maxSingleAmountMinor;
  const maxDailyVolumeMinor =
    overrides.maxDailyVolumeMinor !== undefined
      ? parseMinor(overrides.maxDailyVolumeMinor, 'overrideGuardrails.maxDailyVolumeMinor', 'INVALID_TENANT_POLICY')
      : base.maxDailyVolumeMinor;

  if (maxSingleAmountMinor > base.maxSingleAmountMinor) {
    throw new SelfServePolicyError(
      'POLICY_CONFLICT',
      `overrideGuardrails.maxSingleAmountMinor (${maxSingleAmountMinor.toString()}) exceeds tier ${tier} ceiling (${base.maxSingleAmountMinor.toString()})`,
    );
  }
  if (maxDailyVolumeMinor > base.maxDailyVolumeMinor) {
    throw new SelfServePolicyError(
      'POLICY_CONFLICT',
      `overrideGuardrails.maxDailyVolumeMinor (${maxDailyVolumeMinor.toString()}) exceeds tier ${tier} ceiling (${base.maxDailyVolumeMinor.toString()})`,
    );
  }
  if (maxSingleAmountMinor > maxDailyVolumeMinor) {
    throw new SelfServePolicyError(
      'POLICY_CONFLICT',
      'overrideGuardrails.maxSingleAmountMinor cannot exceed maxDailyVolumeMinor',
    );
  }

  const maxDailyCount = overrides.maxDailyCount ?? base.maxDailyCount;
  if (!Number.isSafeInteger(maxDailyCount) || maxDailyCount < 1 || maxDailyCount > base.maxDailyCount) {
    throw new SelfServePolicyError(
      'POLICY_CONFLICT',
      `overrideGuardrails.maxDailyCount must be between 1 and ${base.maxDailyCount} for tier ${tier}`,
    );
  }

  let allowedCurrencies = base.allowedCurrencies;
  if (overrides.allowedCurrencies !== undefined) {
    if (!Array.isArray(overrides.allowedCurrencies) || overrides.allowedCurrencies.length === 0) {
      throw new SelfServePolicyError('INVALID_TENANT_POLICY', 'overrideGuardrails.allowedCurrencies must be non-empty');
    }
    const baseSet = new Set(base.allowedCurrencies);
    for (const c of overrides.allowedCurrencies) {
      if (typeof c !== 'string' || !CURRENCY_PATTERN.test(c)) {
        throw new SelfServePolicyError('INVALID_TENANT_POLICY', `invalid currency ${String(c)}`);
      }
      if (!baseSet.has(c)) {
        throw new SelfServePolicyError(
          'POLICY_CONFLICT',
          `currency ${c} is not permitted for tier ${tier}`,
        );
      }
    }
    allowedCurrencies = [...new Set(overrides.allowedCurrencies)];
  }

  const maxPolicyRules = overrides.maxPolicyRules ?? base.maxPolicyRules;
  if (!Number.isSafeInteger(maxPolicyRules) || maxPolicyRules < 1 || maxPolicyRules > base.maxPolicyRules) {
    throw new SelfServePolicyError(
      'POLICY_CONFLICT',
      `overrideGuardrails.maxPolicyRules must be between 1 and ${base.maxPolicyRules} for tier ${tier}`,
    );
  }

  let manualReviewThresholdMinor = base.manualReviewThresholdMinor;
  if (overrides.manualReviewThresholdMinor !== undefined) {
    manualReviewThresholdMinor =
      overrides.manualReviewThresholdMinor === null
        ? null
        : parseMinor(
            overrides.manualReviewThresholdMinor,
            'overrideGuardrails.manualReviewThresholdMinor',
            'INVALID_TENANT_POLICY',
          );
  }

  return {
    maxSingleAmountMinor,
    maxDailyVolumeMinor,
    maxDailyCount,
    allowedCurrencies,
    requireEscrowBinding: overrides.requireEscrowBinding ?? base.requireEscrowBinding,
    requireVerifiedDestination: overrides.requireVerifiedDestination ?? base.requireVerifiedDestination,
    allowCustomPolicies: overrides.allowCustomPolicies ?? base.allowCustomPolicies,
    maxPolicyRules,
    manualReviewThresholdMinor,
  };
}

export interface ValidatedSelfServeTenantPolicy extends SelfServeTenantPolicy {
  readonly effectiveGuardrails: SelfServeGuardrails;
  readonly policy: PolicyDocument;
}

/**
 * Validate a self-serve tenant policy profile. Fails closed on any schema violation
 * or tier ceiling breach.
 */
export function validateSelfServeTenantPolicy(input: unknown): ValidatedSelfServeTenantPolicy {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new SelfServePolicyError('INVALID_TENANT_POLICY', 'tenant policy must be an object');
  }
  const candidate = input as Record<string, unknown>;
  if (typeof candidate.tenantId !== 'string' || !ID_PATTERN.test(candidate.tenantId)) {
    throw new SelfServePolicyError('INVALID_TENANT_POLICY', 'tenantId is invalid');
  }
  if (typeof candidate.tier !== 'string' || !TIER_SET.has(candidate.tier)) {
    throw new SelfServePolicyError('INVALID_TENANT_POLICY', `tier must be one of ${SELF_SERVE_TIERS.join(', ')}`);
  }
  if (typeof candidate.enabled !== 'boolean') {
    throw new SelfServePolicyError('INVALID_TENANT_POLICY', 'enabled must be a boolean');
  }
  if (candidate.suspendedReason !== undefined && typeof candidate.suspendedReason !== 'string') {
    throw new SelfServePolicyError('INVALID_TENANT_POLICY', 'suspendedReason must be a string');
  }
  if (
    typeof candidate.updatedAt !== 'number' ||
    !Number.isSafeInteger(candidate.updatedAt) ||
    candidate.updatedAt < 0
  ) {
    throw new SelfServePolicyError('INVALID_TENANT_POLICY', 'updatedAt must be a unix timestamp in seconds');
  }

  const tier = candidate.tier as SelfServeTier;
  const effectiveGuardrails = resolveGuardrails(
    tier,
    candidate.overrideGuardrails as SelfServeGuardrailOverrides | undefined,
  );

  let parsedPolicy: PolicyDocument;
  try {
    parsedPolicy = validatePolicy(candidate.policy);
  } catch (err) {
    if (err instanceof PolicyEvaluationError) {
      throw new SelfServePolicyError('INVALID_TENANT_POLICY', `policy invalid: ${err.message}`);
    }
    throw err;
  }

  if (!effectiveGuardrails.allowCustomPolicies && parsedPolicy.rules.length > 0) {
    throw new SelfServePolicyError('POLICY_CONFLICT', `tier ${tier} does not allow custom policy rules`);
  }
  if (parsedPolicy.rules.length > effectiveGuardrails.maxPolicyRules) {
    throw new SelfServePolicyError(
      'POLICY_CONFLICT',
      `policy has ${parsedPolicy.rules.length} rules; tier ${tier} allows at most ${effectiveGuardrails.maxPolicyRules}`,
    );
  }

  let verifiedDestinations: readonly string[] | undefined;
  if (candidate.verifiedDestinations !== undefined) {
    if (!Array.isArray(candidate.verifiedDestinations)) {
      throw new SelfServePolicyError('INVALID_TENANT_POLICY', 'verifiedDestinations must be an array');
    }
    for (const dest of candidate.verifiedDestinations) {
      if (typeof dest !== 'string' || !ID_PATTERN.test(dest)) {
        throw new SelfServePolicyError('INVALID_TENANT_POLICY', `invalid verified destination: ${String(dest)}`);
      }
    }
    verifiedDestinations = [...new Set(candidate.verifiedDestinations as string[])];
  }

  let allowedFlows: readonly SelfServeFlowKind[] | undefined;
  if (candidate.allowedFlows !== undefined) {
    if (!Array.isArray(candidate.allowedFlows) || candidate.allowedFlows.length === 0) {
      throw new SelfServePolicyError('INVALID_TENANT_POLICY', 'allowedFlows must be a non-empty array');
    }
    for (const flow of candidate.allowedFlows) {
      if (typeof flow !== 'string' || !FLOW_SET.has(flow)) {
        throw new SelfServePolicyError('INVALID_TENANT_POLICY', `invalid flow kind: ${String(flow)}`);
      }
    }
    allowedFlows = [...new Set(candidate.allowedFlows as SelfServeFlowKind[])];
  }

  return {
    tenantId: candidate.tenantId,
    tier,
    enabled: candidate.enabled,
    ...(candidate.suspendedReason !== undefined ? { suspendedReason: candidate.suspendedReason } : {}),
    policy: parsedPolicy,
    ...(verifiedDestinations !== undefined ? { verifiedDestinations } : {}),
    ...(allowedFlows !== undefined ? { allowedFlows } : {}),
    ...(candidate.overrideGuardrails !== undefined
      ? { overrideGuardrails: candidate.overrideGuardrails as SelfServeGuardrailOverrides }
      : {}),
    updatedAt: candidate.updatedAt,
    effectiveGuardrails,
  };
}

const REMEDIATION_CATALOG: Readonly<Record<string, { action: string; selfServeResolvable: boolean }>> = {
  TENANT_DISABLED: {
    action: 'Re-enable payment policy evaluation in Workspace Settings or contact support if suspended.',
    selfServeResolvable: false,
  },
  TENANT_SUSPENDED: {
    action: 'Resolve the compliance hold shown in Billing & Compliance before retrying.',
    selfServeResolvable: false,
  },
  FLOW_NOT_PERMITTED: {
    action: 'Enable this payment flow in Self-Serve Policy Settings before submitting requests.',
    selfServeResolvable: true,
  },
  TIER_SINGLE_AMOUNT_EXCEEDED: {
    action: 'Lower the payment amount below your tier single-transaction cap or upgrade your plan tier.',
    selfServeResolvable: true,
  },
  TIER_DAILY_VOLUME_EXCEEDED: {
    action: 'Wait for the 24-hour rolling volume window to reset or upgrade your plan tier for higher daily limits.',
    selfServeResolvable: true,
  },
  TIER_DAILY_COUNT_EXCEEDED: {
    action: 'Wait for the 24-hour rolling transaction quota to reset or upgrade your plan tier.',
    selfServeResolvable: true,
  },
  TIER_CURRENCY_NOT_ALLOWED: {
    action: 'Use a currency enabled for your tier or upgrade to a tier that supports this settlement currency.',
    selfServeResolvable: true,
  },
  DESTINATION_NOT_VERIFIED: {
    action: 'Add and verify the destination address in Self-Serve Destinations before executing payouts.',
    selfServeResolvable: true,
  },
  ESCROW_REQUIRED: {
    action: 'Attach a funded escrow record for escrow_release flows or when escrow binding is enabled.',
    selfServeResolvable: true,
  },
  ESCROW_NOT_RELEASABLE: {
    action: 'Fund the escrow before attempting release.',
    selfServeResolvable: true,
  },
  ESCROW_EXPIRED: {
    action: 'Create a new escrow with a future deadline; expired escrows cannot be released.',
    selfServeResolvable: true,
  },
  RECIPIENT_MISMATCH: {
    action: 'Ensure the payment intent destination matches the escrow recipient address.',
    selfServeResolvable: true,
  },
  AMOUNT_MISMATCH: {
    action: 'Ensure the payment intent amount matches the funded escrow amount.',
    selfServeResolvable: true,
  },
  CURRENCY_MISMATCH: {
    action: 'Ensure the payment intent currency matches the escrow currency.',
    selfServeResolvable: true,
  },
  AMOUNT_TOO_HIGH: {
    action: 'Reduce the payment amount or adjust your custom max_amount policy rule.',
    selfServeResolvable: true,
  },
  AMOUNT_TOO_LOW: {
    action: 'Increase the payment amount to meet your custom min_amount policy rule.',
    selfServeResolvable: true,
  },
  CURRENCY_NOT_ALLOWED: {
    action: 'Switch to an allowed currency or update your allowed_currencies policy rule.',
    selfServeResolvable: true,
  },
  DESTINATION_NOT_ALLOWED: {
    action: 'Add the destination to your allowed_destinations policy rule before retrying.',
    selfServeResolvable: true,
  },
  NOT_YET_ACTIVE: {
    action: 'Retry after the configured policy time_window.notBefore timestamp.',
    selfServeResolvable: true,
  },
  EXPIRED: {
    action: 'Update or renew the policy time_window.notAfter timestamp.',
    selfServeResolvable: true,
  },
  VELOCITY_EXCEEDED: {
    action: 'Retry after the velocity window elapses or raise the velocity rule threshold.',
    selfServeResolvable: true,
  },
};

function buildRemediationHints(violations: readonly PolicyViolation[]): SelfServeRemediationHint[] {
  const seen = new Set<string>();
  const hints: SelfServeRemediationHint[] = [];
  for (const v of violations) {
    if (seen.has(v.code)) continue;
    seen.add(v.code);
    const catalog = REMEDIATION_CATALOG[v.code];
    hints.push({
      code: v.code,
      action: catalog?.action ?? `Review policy rule ${v.ruleId} (${v.code}) and adjust your self-serve configuration.`,
      selfServeResolvable: catalog?.selfServeResolvable ?? true,
    });
  }
  return hints;
}

/** Deterministic, dependency-free 64-bit FNV-1a hex fingerprint for audit correlation. */
export function computeAuditFingerprint(parts: readonly string[]): string {
  const payload = parts.join('|');
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < payload.length; i++) {
    hash ^= BigInt(payload.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return `sspe_${hash.toString(16).padStart(16, '0')}`;
}

function validateRequest(request: unknown): SelfServeEvaluationRequest {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    throw new SelfServePolicyError('INVALID_REQUEST', 'evaluation request must be an object');
  }
  const candidate = request as Record<string, unknown>;
  if (typeof candidate.requestId !== 'string' || !ID_PATTERN.test(candidate.requestId)) {
    throw new SelfServePolicyError('INVALID_REQUEST', 'requestId is invalid');
  }
  if (typeof candidate.flow !== 'string' || !FLOW_SET.has(candidate.flow)) {
    throw new SelfServePolicyError('INVALID_REQUEST', `flow must be one of ${SELF_SERVE_FLOW_KINDS.join(', ')}`);
  }
  if (
    typeof candidate.nowSeconds !== 'number' ||
    !Number.isSafeInteger(candidate.nowSeconds) ||
    candidate.nowSeconds < 0
  ) {
    throw new SelfServePolicyError('INVALID_REQUEST', 'nowSeconds must be a unix timestamp in seconds');
  }
  if (candidate.history !== undefined && !Array.isArray(candidate.history)) {
    throw new SelfServePolicyError('INVALID_REQUEST', 'history must be an array');
  }
  return request as SelfServeEvaluationRequest;
}

export interface EvaluateSelfServeOptions {
  readonly escrowEvents?: EscrowPolicyEvents;
}

/**
 * Evaluate a self-serve payment/escrow request against both tier guardrails and
 * the tenant's custom policy document (plus escrow binding when applicable).
 */
export function evaluateSelfServePolicy(
  tenantPolicyInput: SelfServeTenantPolicy | unknown,
  requestInput: SelfServeEvaluationRequest | unknown,
  options: EvaluateSelfServeOptions = {},
): SelfServePolicyDecision {
  const tenant = validateSelfServeTenantPolicy(tenantPolicyInput);
  const request = validateRequest(requestInput);
  const guardrails = tenant.effectiveGuardrails;
  const dryRun = Boolean(request.dryRun);

  // Validate intent & run shared policy / escrow gate first so malformed intents always fail closed.
  let baseDecision: PolicyDecision;
  let bindingViolations: PolicyViolation[] = [];
  if (request.escrow !== undefined) {
    const escrowDecision = evaluateEscrowRelease(request.escrow, tenant.policy, request.intent, {
      nowSeconds: request.nowSeconds,
      history: request.history,
      events: options.escrowEvents,
    });
    baseDecision = escrowDecision;
    bindingViolations = escrowDecision.bindingViolations;
  } else {
    baseDecision = evaluatePolicy(tenant.policy, request.intent, {
      nowSeconds: request.nowSeconds,
      history: request.history,
    });
  }

  const intentAmount = parseMinor(request.intent.amountMinor, 'intent.amountMinor', 'INVALID_REQUEST');
  const guardrailViolations: PolicyViolation[] = [];

  // 1. Tenant enabled/suspended status
  if (!tenant.enabled) {
    guardrailViolations.push({
      ruleId: 'self_serve.tenant',
      code: tenant.suspendedReason ? 'TENANT_SUSPENDED' : 'TENANT_DISABLED',
      message: tenant.suspendedReason
        ? `tenant ${tenant.tenantId} is suspended: ${tenant.suspendedReason}`
        : `tenant ${tenant.tenantId} policy evaluation is disabled`,
    });
  }

  // 2. Flow allowlist
  if (tenant.allowedFlows && !tenant.allowedFlows.includes(request.flow)) {
    guardrailViolations.push({
      ruleId: 'self_serve.flow',
      code: 'FLOW_NOT_PERMITTED',
      message: `flow ${request.flow} is not enabled for tenant ${tenant.tenantId}`,
    });
  }

  // 3. Escrow presence requirement
  if ((request.flow === 'escrow_release' || guardrails.requireEscrowBinding) && request.escrow === undefined) {
    guardrailViolations.push({
      ruleId: 'self_serve.escrow_binding',
      code: 'ESCROW_REQUIRED',
      message: `escrow record is required for flow ${request.flow}`,
    });
  }

  // 4. Tier single-transaction amount cap
  if (intentAmount > guardrails.maxSingleAmountMinor) {
    guardrailViolations.push({
      ruleId: 'self_serve.tier_max_amount',
      code: 'TIER_SINGLE_AMOUNT_EXCEEDED',
      message: `amount ${intentAmount.toString()} exceeds tier ${tenant.tier} cap ${guardrails.maxSingleAmountMinor.toString()}`,
    });
  }

  // 5. Tier currency allowlist
  if (!guardrails.allowedCurrencies.includes(request.intent.currency)) {
    guardrailViolations.push({
      ruleId: 'self_serve.tier_currency',
      code: 'TIER_CURRENCY_NOT_ALLOWED',
      message: `currency ${request.intent.currency} is not permitted on tier ${tenant.tier}`,
    });
  }

  // 6. Verified destination check
  if (guardrails.requireVerifiedDestination) {
    const verified = tenant.verifiedDestinations ?? [];
    if (!verified.includes(request.intent.destination)) {
      guardrailViolations.push({
        ruleId: 'self_serve.verified_destination',
        code: 'DESTINATION_NOT_VERIFIED',
        message: `destination ${request.intent.destination} is not verified for tenant ${tenant.tenantId}`,
      });
    }
  }

  // 7. Rolling 24h count & volume guardrails
  const windowStart = request.nowSeconds - ROLLING_DAY_SECONDS;
  let dailyCountBefore = 0;
  let dailyVolumeBefore = 0n;
  for (const entry of request.history ?? []) {
    if (
      typeof entry === 'object' &&
      entry !== null &&
      typeof entry.at === 'number' &&
      Number.isSafeInteger(entry.at) &&
      entry.at >= windowStart &&
      entry.at <= request.nowSeconds
    ) {
      dailyCountBefore += 1;
      if (entry.amountMinor !== undefined) {
        dailyVolumeBefore += parseMinor(entry.amountMinor, 'history.amountMinor', 'INVALID_REQUEST');
      }
    }
  }

  const dailyVolumeAfter = dailyVolumeBefore + intentAmount;
  if (dailyCountBefore >= guardrails.maxDailyCount) {
    guardrailViolations.push({
      ruleId: 'self_serve.tier_daily_count',
      code: 'TIER_DAILY_COUNT_EXCEEDED',
      message: `24h transaction count ${dailyCountBefore} reached tier ${tenant.tier} limit ${guardrails.maxDailyCount}`,
    });
  }
  if (dailyVolumeAfter > guardrails.maxDailyVolumeMinor) {
    guardrailViolations.push({
      ruleId: 'self_serve.tier_daily_volume',
      code: 'TIER_DAILY_VOLUME_EXCEEDED',
      message: `24h volume ${dailyVolumeAfter.toString()} exceeds tier ${tenant.tier} limit ${guardrails.maxDailyVolumeMinor.toString()}`,
    });
  }

  // Policy violations without duplicating binding violations
  const bindingSet = new Set(bindingViolations);
  const policyViolations = baseDecision.violations.filter((v) => !bindingSet.has(v));
  const violations = [...guardrailViolations, ...bindingViolations, ...policyViolations];

  let outcome: SelfServeOutcome;
  let reviewReason: string | undefined;
  if (violations.length > 0) {
    outcome = 'deny';
  } else if (
    guardrails.manualReviewThresholdMinor !== null &&
    intentAmount > guardrails.manualReviewThresholdMinor
  ) {
    outcome = 'require_review';
    reviewReason = `amount ${intentAmount.toString()} exceeds self-serve auto-approve threshold ${guardrails.manualReviewThresholdMinor.toString()}`;
  } else {
    outcome = 'allow';
  }

  const auditFingerprint = computeAuditFingerprint([
    String(SELF_SERVE_POLICY_CONTRACT_VERSION),
    tenant.tenantId,
    tenant.tier,
    String(tenant.policy.version),
    request.requestId,
    request.flow,
    baseDecision.paymentId,
    outcome,
    violations.map((v) => `${v.ruleId}:${v.code}`).join(','),
  ]);

  return {
    contractVersion: SELF_SERVE_POLICY_CONTRACT_VERSION,
    requestId: request.requestId,
    tenantId: tenant.tenantId,
    tier: tenant.tier,
    flow: request.flow,
    paymentId: baseDecision.paymentId,
    policyVersion: tenant.policy.version,
    evaluatedAt: request.nowSeconds,
    outcome,
    allowed: outcome === 'allow',
    requiresReview: outcome === 'require_review',
    ...(reviewReason !== undefined ? { reviewReason } : {}),
    dryRun,
    checkedRules: baseDecision.checkedRules + 7,
    guardrailViolations,
    bindingViolations,
    policyViolations,
    violations,
    remediationHints: buildRemediationHints(violations),
    dailyUsage: {
      countBefore: dailyCountBefore,
      volumeMinorBefore: dailyVolumeBefore.toString(),
      volumeMinorAfter: dailyVolumeAfter.toString(),
    },
    auditFingerprint,
  };
}

/**
 * Dry-run a draft self-serve policy against a batch of sample requests so self-serve
 * users can preview impact before publishing.
 */
export function simulateSelfServePolicyBatch(
  draftTenantPolicy: SelfServeTenantPolicy | unknown,
  requests: readonly SelfServeEvaluationRequest[],
): SelfServeSimulationSummary {
  const validated = validateSelfServeTenantPolicy(draftTenantPolicy);
  if (!Array.isArray(requests)) {
    throw new SelfServePolicyError('INVALID_REQUEST', 'requests must be an array');
  }
  const decisions = requests.map((req) =>
    evaluateSelfServePolicy(validated, { ...req, dryRun: true }),
  );
  let allowed = 0;
  let requireReview = 0;
  let denied = 0;
  for (const d of decisions) {
    if (d.outcome === 'allow') allowed += 1;
    else if (d.outcome === 'require_review') requireReview += 1;
    else denied += 1;
  }
  return {
    tenantId: validated.tenantId,
    policyVersion: validated.policy.version,
    total: decisions.length,
    allowed,
    requireReview,
    denied,
    decisions,
  };
}
