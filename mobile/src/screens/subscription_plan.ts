/**
 * Subscription plan screen with slashing evidence — Issue #1826
 *
 * Mobile screen for viewing, managing, and slashing subscription plans.
 * Displays plan details and provides actions to submit slashing evidence
 * or cancel/activate plans.
 */

import { SlashingEvidence, SlashingEvidenceStatus, SubscriptionPlanStatus, SubscriptionPlanWithEvidence, createSlashingEvidence, slashSubscriptionPlan, validateSlashingEvidenceForPlan } from '../../sdk/src/subscriptions';

const VALID_INTERVALS = ['daily', 'weekly', 'monthly', 'yearly'] as const;

function isValidInterval(interval: string): interval is (typeof VALID_INTERVALS)[number] {
  return VALID_INTERVALS.includes(interval);
}

/**
 * Formats a subscription plan for display in the mobile UI.
 */
export function formatPlanForDisplay(plan: SubscriptionPlanWithEvidence): string {
  const intervalLabels: Record<string, string> = {
    daily: 'Daily',
    weekly: 'Weekly',
    monthly: 'Monthly',
    yearly: 'Yearly',
  };

  const interval = intervalLabels[plan.interval] || plan.interval;
  const statusLabel = SubscriptionPlanStatus[plan.status as keyof typeof SubscriptionPlanStatus] || plan.status;

  let evidenceInfo = '';
  if (plan.slashingEvidence) {
    const evidence = plan.slashingEvidence;
    const status = SlashingEvidenceStatus[evidence.status as keyof typeof SlashingEvidenceStatus] || evidence.status;
    evidenceInfo = `\nSlashing Evidence: ${evidence.evidenceType} (${status}) by ${evidence.slashedBy}`;
  }

  return `Plan: ${plan.name}\nInterval: ${interval}\nAmount: ${plan.amount} ${plan.currency}\nStatus: ${statusLabel}${evidenceInfo}`;
}

/**
 * Validates a subscription plan input object.
 * Returns an error message if invalid, or undefined if valid.
 */
export function validatePlanInput(input: Record<string, unknown>): string | undefined {
  if (typeof input.name !== 'string' || input.name.trim().length === 0) {
    return 'Plan name is required and must be non-empty';
  }

  if (typeof input.interval !== 'string' || !isValidInterval(input.interval)) {
    return `Interval must be one of: ${VALID_INTERVALS.join(', ')}`;
  }

  if (typeof input.amount !== 'number' || !Number.isFinite(input.amount) || input.amount <= 0) {
    return 'Amount must be a positive number';
  }

  if (typeof input.currency !== 'string' || input.currency.trim().length === 0) {
    return 'Currency must be a non-empty string';
  }

  if (input.trialDays !== undefined && (typeof input.trialDays !== 'number' || input.trialDays < 0)) {
    return 'Trial days must be a non-negative number';
  }

  return undefined;
}

/**
 * Submits slashing evidence for a subscription plan.
 * Validates the plan and evidence before slashing.
 */
export async function handleSlashPlan(
  plan: SubscriptionPlanWithEvidence,
  evidence: {
    evidenceType: SlashingEvidence['evidenceType'];
    evidenceData: Record<string, unknown>;
    evidenceHash: string;
    slashedBy: string;
  },
): Promise<SubscriptionPlanWithEvidence> {
  const slashingEvidence = createSlashingEvidence(evidence);
  const validationError = validateSlashingEvidenceForPlan(plan, slashingEvidence);

  if (validationError) {
    throw new Error(validationError);
  }

  return slashSubscriptionPlan(plan, slashingEvidence);
}

/**
 * Checks if a plan can be slashed (must be active and have no pending evidence).
 */
export function canPlanBeSlashed(plan: SubscriptionPlanWithEvidence): boolean {
  if (plan.status !== 'active') {
    return false;
  }
  if (plan.slashingEvidence && plan.slashingEvidence.status === 'pending') {
    return false;
  }
  return true;
}

export { VALID_INTERVALS, isValidInterval };
