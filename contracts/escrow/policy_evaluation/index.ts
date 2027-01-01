/**
 * Self-serve escrow policy evaluation engine (#1719).
 *
 * Composes the shared zero-dependency payment policy evaluator
 * (`packages/agent-sdk/policy_evaluation`) with self-serve flow controls:
 * flow binding, actor allowlists, destination denylists, rolling 24h volume
 * caps, step-up verification thresholds, and batch dry-run simulation.
 */
import {
  evaluatePolicy,
  PolicyEvaluationError,
  type PolicyDocument,
  type PolicyHistoryEntry,
  type PolicyIntent,
  type PolicyViolation,
} from '../../../packages/agent-sdk/policy_evaluation/index.js';

export const SELF_SERVE_POLICY_SCHEMA_VERSION = 1 as const;
export const ROLLING_DAY_SECONDS = 86_400;

export type SelfServeFlowKind =
  | 'onboarding'
  | 'checkout'
  | 'payout'
  | 'refund'
  | 'subscription';

export type SelfServeTier = 'sandbox' | 'starter' | 'growth' | 'enterprise';

export type SelfServeDecisionOutcome = 'allow' | 'require_step_up' | 'deny';

export interface SelfServeHistoryEntry extends PolicyHistoryEntry {
  /** Amount in minor units for rolling 24h volume tracking. */
  amountMinor?: bigint | string;
  currency?: string;
}

export interface SelfServePolicyProfile {
  profileId: string;
  tenantId: string;
  flow: SelfServeFlowKind;
  tier: SelfServeTier;
  revision: number;
  basePolicy: PolicyDocument;
  /** Amounts strictly above this threshold require step-up verification. */
  stepUpThresholdMinor?: bigint | string;
  /** Rolling 24h aggregate spend ceiling (inclusive) in minor units. */
  maxDailyVolumeMinor?: bigint | string;
  /** Optional list of allowed self-serve actor IDs. */
  allowedActors?: readonly string[];
  /** Destinations that are unconditionally denied. */
  blockedDestinations?: readonly string[];
}

export interface SelfServeEvaluationInput {
  escrowId: string;
  flow: SelfServeFlowKind;
  actorId: string;
  intent: PolicyIntent;
  nowSeconds: number;
  history?: readonly SelfServeHistoryEntry[];
  stepUpVerified?: boolean;
}

export interface SelfServePolicyDecision {
  schemaVersion: typeof SELF_SERVE_POLICY_SCHEMA_VERSION;
  profileId: string;
  tenantId: string;
  revision: number;
  escrowId: string;
  paymentId: string;
  flow: SelfServeFlowKind;
  tier: SelfServeTier;
  outcome: SelfServeDecisionOutcome;
  allowed: boolean;
  stepUpRequired: boolean;
  evaluatedAt: number;
  checkedRules: number;
  rollingDailyVolumeMinor: string;
  violations: PolicyViolation[];
}

export interface SelfServeSimulationResult {
  profileId: string;
  revision: number;
  total: number;
  allowedCount: number;
  stepUpCount: number;
  deniedCount: number;
  decisions: SelfServePolicyDecision[];
}

export type SelfServePolicyErrorCode = 'INVALID_PROFILE' | 'INVALID_INPUT' | 'INVALID_POLICY';

export class SelfServePolicyError extends Error {
  readonly code: SelfServePolicyErrorCode;

  constructor(code: SelfServePolicyErrorCode, message: string) {
    super(message);
    this.name = 'SelfServePolicyError';
    this.code = code;
  }
}

const VALID_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const VALID_UINT = /^(0|[1-9][0-9]{0,37})$/;
const VALID_FLOWS = new Set<SelfServeFlowKind>([
  'onboarding',
  'checkout',
  'payout',
  'refund',
  'subscription',
]);
const VALID_TIERS = new Set<SelfServeTier>(['sandbox', 'starter', 'growth', 'enterprise']);

function parseMinor(value: unknown, field: string, code: SelfServePolicyErrorCode): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new SelfServePolicyError(code, `${field} must not be negative`);
    return value;
  }
  if (typeof value === 'string' && VALID_UINT.test(value)) {
    return BigInt(value);
  }
  throw new SelfServePolicyError(code, `${field} must be a non-negative integer in minor units`);
}

function validateId(value: unknown, field: string, code: SelfServePolicyErrorCode): string {
  if (typeof value !== 'string' || !VALID_ID.test(value)) {
    throw new SelfServePolicyError(code, `${field} is invalid`);
  }
  return value;
}

export function validateSelfServeProfile(profile: SelfServePolicyProfile): void {
  if (!profile || typeof profile !== 'object') {
    throw new SelfServePolicyError('INVALID_PROFILE', 'profile must be an object');
  }
  validateId(profile.profileId, 'profileId', 'INVALID_PROFILE');
  validateId(profile.tenantId, 'tenantId', 'INVALID_PROFILE');
  if (!VALID_FLOWS.has(profile.flow)) {
    throw new SelfServePolicyError('INVALID_PROFILE', `unsupported flow: ${String(profile.flow)}`);
  }
  if (!VALID_TIERS.has(profile.tier)) {
    throw new SelfServePolicyError('INVALID_PROFILE', `unsupported tier: ${String(profile.tier)}`);
  }
  if (!Number.isSafeInteger(profile.revision) || profile.revision < 1) {
    throw new SelfServePolicyError('INVALID_PROFILE', 'revision must be a positive integer');
  }
  if (profile.stepUpThresholdMinor !== undefined) {
    parseMinor(profile.stepUpThresholdMinor, 'stepUpThresholdMinor', 'INVALID_PROFILE');
  }
  if (profile.maxDailyVolumeMinor !== undefined) {
    parseMinor(profile.maxDailyVolumeMinor, 'maxDailyVolumeMinor', 'INVALID_PROFILE');
  }
  if (profile.allowedActors !== undefined) {
    if (!Array.isArray(profile.allowedActors)) {
      throw new SelfServePolicyError('INVALID_PROFILE', 'allowedActors must be an array');
    }
    for (const actor of profile.allowedActors) {
      validateId(actor, 'allowedActors[]', 'INVALID_PROFILE');
    }
  }
  if (profile.blockedDestinations !== undefined) {
    if (!Array.isArray(profile.blockedDestinations)) {
      throw new SelfServePolicyError('INVALID_PROFILE', 'blockedDestinations must be an array');
    }
    for (const dest of profile.blockedDestinations) {
      validateId(dest, 'blockedDestinations[]', 'INVALID_PROFILE');
    }
  }
}

/**
 * Construct a fail-closed default self-serve policy profile for a tenant, flow, and tier.
 */
export function buildDefaultSelfServeProfile(
  tenantId: string,
  flow: SelfServeFlowKind,
  tier: SelfServeTier,
  currency = 'USD',
): SelfServePolicyProfile {
  validateId(tenantId, 'tenantId', 'INVALID_PROFILE');
  if (!VALID_FLOWS.has(flow)) {
    throw new SelfServePolicyError('INVALID_PROFILE', `unsupported flow: ${String(flow)}`);
  }
  if (!VALID_TIERS.has(tier)) {
    throw new SelfServePolicyError('INVALID_PROFILE', `unsupported tier: ${String(tier)}`);
  }

  const tierLimits: Record<
    SelfServeTier,
    { maxSingle: bigint; stepUp: bigint; daily: bigint; velocityPerHour: number }
  > = {
    sandbox: { maxSingle: 10_000n, stepUp: 5_000n, daily: 25_000n, velocityPerHour: 10 },
    starter: { maxSingle: 100_000n, stepUp: 25_000n, daily: 250_000n, velocityPerHour: 30 },
    growth: { maxSingle: 500_000n, stepUp: 100_000n, daily: 2_000_000n, velocityPerHour: 120 },
    enterprise: {
      maxSingle: 5_000_000n,
      stepUp: 1_000_000n,
      daily: 25_000_000n,
      velocityPerHour: 500,
    },
  };

  const limits = tierLimits[tier];
  return {
    profileId: `ssp_${tenantId}_${flow}_${tier}_v1`,
    tenantId,
    flow,
    tier,
    revision: 1,
    stepUpThresholdMinor: limits.stepUp,
    maxDailyVolumeMinor: limits.daily,
    basePolicy: {
      version: 1,
      rules: [
        { id: 'self_serve.min_amount', kind: 'min_amount', amountMinor: 1n },
        { id: 'self_serve.max_amount', kind: 'max_amount', amountMinor: limits.maxSingle, currency },
        { id: 'self_serve.currencies', kind: 'allowed_currencies', currencies: [currency] },
        {
          id: 'self_serve.hourly_velocity',
          kind: 'velocity',
          maxCount: limits.velocityPerHour,
          windowSeconds: 3600,
        },
      ],
    },
  };
}

/**
 * Evaluate a single self-serve escrow payment intent against a validated profile.
 * Fails closed by throwing `SelfServePolicyError` on malformed profiles, policies, or inputs.
 */
export function evaluateSelfServePolicy(
  profile: SelfServePolicyProfile,
  input: SelfServeEvaluationInput,
): SelfServePolicyDecision {
  validateSelfServeProfile(profile);
  if (!input || typeof input !== 'object') {
    throw new SelfServePolicyError('INVALID_INPUT', 'evaluation input must be an object');
  }
  validateId(input.escrowId, 'escrowId', 'INVALID_INPUT');
  validateId(input.actorId, 'actorId', 'INVALID_INPUT');
  if (!VALID_FLOWS.has(input.flow)) {
    throw new SelfServePolicyError('INVALID_INPUT', `unsupported flow: ${String(input.flow)}`);
  }
  if (!Number.isSafeInteger(input.nowSeconds) || input.nowSeconds < 0) {
    throw new SelfServePolicyError('INVALID_INPUT', 'nowSeconds must be a non-negative safe integer');
  }

  let baseDecision;
  try {
    baseDecision = evaluatePolicy(profile.basePolicy, input.intent, {
      nowSeconds: input.nowSeconds,
      history: input.history,
    });
  } catch (err) {
    if (err instanceof PolicyEvaluationError) {
      throw new SelfServePolicyError(
        err.code === 'INVALID_POLICY' ? 'INVALID_POLICY' : 'INVALID_INPUT',
        err.message,
      );
    }
    throw err;
  }

  const violations: PolicyViolation[] = [...baseDecision.violations];
  let checkedRules = baseDecision.checkedRules;
  const intentAmount = parseMinor(input.intent.amountMinor, 'intent.amountMinor', 'INVALID_INPUT');

  // 1. Flow binding
  checkedRules += 1;
  if (input.flow !== profile.flow) {
    violations.push({
      ruleId: 'self_serve.flow_binding',
      code: 'FLOW_MISMATCH',
      message: `intent flow "${input.flow}" does not match profile flow "${profile.flow}"`,
    });
  }

  // 2. Actor allowlist
  if (profile.allowedActors && profile.allowedActors.length > 0) {
    checkedRules += 1;
    if (!profile.allowedActors.includes(input.actorId)) {
      violations.push({
        ruleId: 'self_serve.allowed_actors',
        code: 'ACTOR_NOT_ALLOWED',
        message: `actor "${input.actorId}" is not permitted for flow "${profile.flow}"`,
      });
    }
  }

  // 3. Destination denylist
  if (profile.blockedDestinations && profile.blockedDestinations.length > 0) {
    checkedRules += 1;
    if (profile.blockedDestinations.includes(input.intent.destination)) {
      violations.push({
        ruleId: 'self_serve.blocked_destinations',
        code: 'DESTINATION_BLOCKED',
        message: `destination "${input.intent.destination}" is blocked by self-serve policy`,
      });
    }
  }

  // 4. Rolling 24h volume cap
  const windowStart = input.nowSeconds - ROLLING_DAY_SECONDS;
  let historicalDailyVolume = 0n;
  for (const entry of input.history ?? []) {
    if (
      typeof entry.at === 'number' &&
      entry.at >= windowStart &&
      entry.at <= input.nowSeconds &&
      entry.amountMinor !== undefined &&
      (entry.currency === undefined || entry.currency === input.intent.currency)
    ) {
      historicalDailyVolume += parseMinor(entry.amountMinor, 'history[].amountMinor', 'INVALID_INPUT');
    }
  }
  const projectedDailyVolume = historicalDailyVolume + intentAmount;

  if (profile.maxDailyVolumeMinor !== undefined) {
    checkedRules += 1;
    const dailyCap = parseMinor(profile.maxDailyVolumeMinor, 'maxDailyVolumeMinor', 'INVALID_PROFILE');
    if (projectedDailyVolume > dailyCap) {
      violations.push({
        ruleId: 'self_serve.max_daily_volume',
        code: 'DAILY_VOLUME_EXCEEDED',
        message: `projected 24h volume ${projectedDailyVolume.toString()} exceeds cap ${dailyCap.toString()}`,
      });
    }
  }

  // 5. Step-up verification threshold
  let stepUpRequired = false;
  if (profile.stepUpThresholdMinor !== undefined) {
    checkedRules += 1;
    const threshold = parseMinor(
      profile.stepUpThresholdMinor,
      'stepUpThresholdMinor',
      'INVALID_PROFILE',
    );
    if (intentAmount > threshold && !input.stepUpVerified) {
      stepUpRequired = true;
    }
  }

  let outcome: SelfServeDecisionOutcome;
  if (violations.length > 0) {
    outcome = 'deny';
  } else if (stepUpRequired) {
    outcome = 'require_step_up';
  } else {
    outcome = 'allow';
  }

  return {
    schemaVersion: SELF_SERVE_POLICY_SCHEMA_VERSION,
    profileId: profile.profileId,
    tenantId: profile.tenantId,
    revision: profile.revision,
    escrowId: input.escrowId,
    paymentId: input.intent.paymentId,
    flow: input.flow,
    tier: profile.tier,
    outcome,
    allowed: outcome === 'allow',
    stepUpRequired,
    evaluatedAt: input.nowSeconds,
    checkedRules,
    rollingDailyVolumeMinor: projectedDailyVolume.toString(),
    violations,
  };
}

/**
 * Dry-run a candidate self-serve policy profile against a batch of sample or historical intents.
 */
export function simulateSelfServePolicy(
  profile: SelfServePolicyProfile,
  inputs: readonly SelfServeEvaluationInput[],
): SelfServeSimulationResult {
  validateSelfServeProfile(profile);
  const decisions = inputs.map((item) => evaluateSelfServePolicy(profile, item));
  let allowedCount = 0;
  let stepUpCount = 0;
  let deniedCount = 0;
  for (const decision of decisions) {
    if (decision.outcome === 'allow') allowedCount += 1;
    else if (decision.outcome === 'require_step_up') stepUpCount += 1;
    else deniedCount += 1;
  }
  return {
    profileId: profile.profileId,
    revision: profile.revision,
    total: decisions.length,
    allowedCount,
    stepUpCount,
    deniedCount,
    decisions,
  };
}
