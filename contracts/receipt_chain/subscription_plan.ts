/**
 * Subscription plan with slashing evidence — Issue #1826
 *
 * Restricts subscription plans using slashing evidence that proves a plan
 * is invalid, compromised, or should be retired. Slashing evidence is
 * cryptographic proof that a plan's metadata or parameters are fraudulent
 * or no longer valid.
 *
 * Key concepts:
 *   - `SlashingEvidence` — cryptographic proof linking a plan ID to a
 *     violation (double-spend, unauthorized modification, etc.)
 *   - `slashedAt` — timestamp when the plan was slashed
 *   - `slashedBy` — identity of the party that submitted the evidence
 *   - `reason` — human-readable reason for slashing
 */

export type SubscriptionPlanStatus = 'active' | 'paused' | 'cancelled' | 'slashed' | 'downgraded';

export type SlashingEvidenceStatus = 'pending' | 'confirmed' | 'rejected';

export interface SlashingEvidence {
  id: string;
  planId: string;
  evidenceType: 'double_spend' | 'unauthorized_modification' | 'fraud' | 'compliance_violation';
  evidenceHash: string;
  evidenceData: Record<string, unknown>;
  slashedBy: string;
  slashedAt: number;
  status: SlashingEvidenceStatus;
  resolvedAt?: number;
  resolution?: Record<string, unknown>;
}

export interface SubscriptionPlanWithEvidence {
  id: string;
  merchantId: string;
  name: string;
  description?: string;
  interval: 'daily' | 'weekly' | 'monthly' | 'yearly';
  amount: number;
  currency: string;
  trialDays?: number;
  isActive: boolean;
  status: SubscriptionPlanStatus;
  createdAt: string;
  updatedAt: string;
  slashingEvidence?: SlashingEvidence;
}

/**
 * Creates slashing evidence for a subscription plan.
 * Validates the evidence input and returns a SlashingEvidence object.
 */
export function createSlashingEvidence(
  input: {
    planId: string;
    evidenceType: SlashingEvidence['evidenceType'];
    evidenceData: Record<string, unknown>;
    evidenceHash: string;
    slashedBy: string;
  },
): SlashingEvidence {
  const now = Math.floor(Date.now() / 1000);

  if (
    typeof input.planId !== 'string' ||
    input.planId.trim().length === 0
  ) {
    throw new Error('planId must be a non-empty string');
  }

  const validTypes = ['double_spend', 'unauthorized_modification', 'fraud', 'compliance_violation'];
  if (!validTypes.includes(input.evidenceType)) {
    throw new Error('evidenceType must be one of: ' + validTypes.join(', '));
  }

  if (
    typeof input.evidenceHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(input.evidenceHash)
  ) {
    throw new Error('evidenceHash must be a 64-character hex string');
  }

  if (
    typeof input.evidenceData !== 'object' ||
    input.evidenceData === null ||
    Array.isArray(input.evidenceData)
  ) {
    throw new Error('evidenceData must be a non-null object');
  }

  if (
    typeof input.slashedBy !== 'string' ||
    input.slashedBy.trim().length === 0
  ) {
    throw new Error('slashedBy must be a non-empty string');
  }

  return {
    id: `ev_${Math.random().toString(36).slice(2, 16)}`,
    planId: input.planId,
    evidenceType: input.evidenceType,
    evidenceHash: input.evidenceHash,
    evidenceData: input.evidenceData,
    slashedBy: input.slashedBy,
    slashedAt: now,
    status: 'pending',
  };
}

/**
 * Slashes (marks as slashed) a subscription plan using the provided evidence.
 * Returns the updated plan status.
 */
export function slashSubscriptionPlan(
  plan: SubscriptionPlanWithEvidence,
  evidence: SlashingEvidence,
): SubscriptionPlanWithEvidence {
  const updatedPlan = {
    ...plan,
    status: 'slashed',
    updatedAt: new Date().toISOString(),
  };

  // Associate evidence with the plan
  updatedPlan.slashingEvidence = evidence;

  // Mark evidence as confirmed
  evidence.status = 'confirmed';
  evidence.resolvedAt = Math.floor(Date.now() / 1000);

  return updatedPlan;
}

/**
 * Validates that slashing evidence is applicable to a given plan.
 * Returns an error message if validation fails, or undefined if valid.
 */
export function validateSlashingEvidenceForPlan(
  plan: SubscriptionPlanWithEvidence,
  evidence: SlashingEvidence,
): string | undefined {
  if (plan.status !== 'active') {
    return 'Cannot slash a plan that is not active';
  }

  if (evidence.status !== 'pending') {
    return 'Evidence must be in pending status';
  }

  if (!plan.slashingEvidence) {
    return 'Plan has no existing slashing evidence';
  }

  if (evidence.planId !== plan.id) {
    return 'Evidence planId does not match the target plan';
  }

  return undefined;
}

export type { SlashingEvidenceStatus, SubscriptionPlanStatus };
