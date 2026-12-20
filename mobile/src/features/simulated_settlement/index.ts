/**
 * Simulated settlement with human-in-the-loop (HITL) review (#1758).
 *
 * Uses exact bigint minor-unit arithmetic for settlement previews, triggers
 * mandatory human review when risk thresholds or flags trip, enforces
 * four-eyes separation (`reviewerId !== requestedBy`) and simulation expiry,
 * and emits structured audit/telemetry events.
 */

export type SettlementReviewStatus =
  | 'auto_approved'
  | 'pending_review'
  | 'approved'
  | 'rejected'
  | 'expired';

export type SettlementRiskFlag =
  | 'high_amount'
  | 'cross_border'
  | 'first_time_beneficiary';

export interface SimulatedSettlementInput {
  simulationId: string;
  tenantId: string;
  requestedBy: string;
  beneficiaryId: string;
  currency: string;
  /** Positive integer minor units as decimal string or bigint. */
  grossAmountMinor: string | bigint;
  /** Fee in basis points (0..10_000). */
  feeBps: number;
  crossBorder?: boolean;
  firstTimeBeneficiary?: boolean;
  /** Threshold above which HITL review is required (default 100_000 minor units). */
  reviewThresholdMinor?: string | bigint;
  /** Validity window for pending review (default 15 minutes). */
  reviewTtlMs?: number;
}

export interface SettlementReviewDecision {
  readonly reviewerId: string;
  readonly decision: 'approve' | 'reject';
  readonly rationale: string;
  readonly decidedAtMs: number;
}

export interface SimulatedSettlement {
  readonly version: 1;
  readonly simulationId: string;
  readonly tenantId: string;
  readonly requestedBy: string;
  readonly beneficiaryId: string;
  readonly currency: string;
  readonly grossAmountMinor: string;
  readonly feeAmountMinor: string;
  readonly netAmountMinor: string;
  readonly riskFlags: readonly SettlementRiskFlag[];
  readonly requiresHumanReview: boolean;
  readonly status: SettlementReviewStatus;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly decision: SettlementReviewDecision | null;
}

export interface SimulatedSettlementTelemetryEvent {
  readonly event:
    | 'simulated_settlement.auto_approved'
    | 'simulated_settlement.review_required'
    | 'simulated_settlement.approved'
    | 'simulated_settlement.rejected'
    | 'simulated_settlement.expired';
  readonly simulationId: string;
  readonly tenantId: string;
  readonly status: SettlementReviewStatus;
  readonly riskFlags: readonly SettlementRiskFlag[];
  readonly actorId: string;
}

export type SimulatedSettlementErrorCode =
  | 'INVALID_INPUT'
  | 'SELF_APPROVAL_FORBIDDEN'
  | 'RATIONALE_REQUIRED'
  | 'NOT_PENDING_REVIEW'
  | 'SIMULATION_EXPIRED';

export class SimulatedSettlementError extends Error {
  readonly code: SimulatedSettlementErrorCode;

  constructor(code: SimulatedSettlementErrorCode, message: string) {
    super(message);
    this.name = 'SimulatedSettlementError';
    this.code = code;
  }
}

const ID_PATTERN = /^[A-Za-z0-9._:-]{2,64}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,18})$/;
const DEFAULT_REVIEW_THRESHOLD_MINOR = 100_000n;
const DEFAULT_REVIEW_TTL_MS = 15 * 60_000;

function parseMinor(value: string | bigint, field: string): bigint {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new SimulatedSettlementError('INVALID_INPUT', `${field} must not be negative`);
    }
    return value;
  }
  if (typeof value === 'string' && AMOUNT_PATTERN.test(value)) {
    return BigInt(value);
  }
  throw new SimulatedSettlementError(
    'INVALID_INPUT',
    `${field} must be a non-negative integer in minor units`,
  );
}

function assertId(value: string, field: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value.trim())) {
    throw new SimulatedSettlementError('INVALID_INPUT', `invalid ${field}`);
  }
  return value.trim();
}

export function simulateSettlement(
  input: SimulatedSettlementInput,
  options: {
    now?: () => number;
    onEvent?: (event: SimulatedSettlementTelemetryEvent) => void;
  } = {},
): SimulatedSettlement {
  const nowMs = (options.now ?? (() => Date.now()))();
  const simulationId = assertId(input.simulationId, 'simulationId');
  const tenantId = assertId(input.tenantId, 'tenantId');
  const requestedBy = assertId(input.requestedBy, 'requestedBy');
  const beneficiaryId = assertId(input.beneficiaryId, 'beneficiaryId');

  if (typeof input.currency !== 'string' || !CURRENCY_PATTERN.test(input.currency)) {
    throw new SimulatedSettlementError('INVALID_INPUT', 'currency must be a 3-letter ISO code');
  }
  const gross = parseMinor(input.grossAmountMinor, 'grossAmountMinor');
  if (gross <= 0n) {
    throw new SimulatedSettlementError('INVALID_INPUT', 'grossAmountMinor must be > 0');
  }
  if (!Number.isSafeInteger(input.feeBps) || input.feeBps < 0 || input.feeBps > 10_000) {
    throw new SimulatedSettlementError('INVALID_INPUT', 'feeBps must be an integer from 0 to 10000');
  }

  const threshold =
    input.reviewThresholdMinor !== undefined
      ? parseMinor(input.reviewThresholdMinor, 'reviewThresholdMinor')
      : DEFAULT_REVIEW_THRESHOLD_MINOR;
  const reviewTtlMs = input.reviewTtlMs ?? DEFAULT_REVIEW_TTL_MS;
  if (!Number.isFinite(reviewTtlMs) || reviewTtlMs <= 0) {
    throw new SimulatedSettlementError('INVALID_INPUT', 'reviewTtlMs must be > 0');
  }

  // Exact integer fee calculation rounded up (ceil) so net never exceeds gross
  const fee = (gross * BigInt(input.feeBps) + 9_999n) / 10_000n;
  const net = gross - fee;

  const riskFlags: SettlementRiskFlag[] = [];
  if (gross >= threshold) riskFlags.push('high_amount');
  if (input.crossBorder) riskFlags.push('cross_border');
  if (input.firstTimeBeneficiary) riskFlags.push('first_time_beneficiary');

  const requiresHumanReview = riskFlags.length > 0;
  const status: SettlementReviewStatus = requiresHumanReview ? 'pending_review' : 'auto_approved';

  const result: SimulatedSettlement = Object.freeze({
    version: 1,
    simulationId,
    tenantId,
    requestedBy,
    beneficiaryId,
    currency: input.currency,
    grossAmountMinor: gross.toString(),
    feeAmountMinor: fee.toString(),
    netAmountMinor: net.toString(),
    riskFlags: Object.freeze(riskFlags),
    requiresHumanReview,
    status,
    createdAtMs: nowMs,
    expiresAtMs: nowMs + reviewTtlMs,
    decision: null,
  });

  options.onEvent?.({
    event: requiresHumanReview
      ? 'simulated_settlement.review_required'
      : 'simulated_settlement.auto_approved',
    simulationId,
    tenantId,
    status,
    riskFlags: result.riskFlags,
    actorId: requestedBy,
  });

  return result;
}

export function applySettlementReviewDecision(
  simulation: SimulatedSettlement,
  input: { reviewerId: string; decision: 'approve' | 'reject'; rationale?: string },
  options: {
    now?: () => number;
    onEvent?: (event: SimulatedSettlementTelemetryEvent) => void;
  } = {},
): SimulatedSettlement {
  const nowMs = (options.now ?? (() => Date.now()))();
  const reviewerId = assertId(input.reviewerId, 'reviewerId');

  if (simulation.status !== 'pending_review') {
    throw new SimulatedSettlementError(
      'NOT_PENDING_REVIEW',
      `simulation ${simulation.simulationId} is in terminal state "${simulation.status}"`,
    );
  }
  if (nowMs > simulation.expiresAtMs) {
    throw new SimulatedSettlementError(
      'SIMULATION_EXPIRED',
      `simulation ${simulation.simulationId} expired before review decision`,
    );
  }
  if (reviewerId === simulation.requestedBy) {
    throw new SimulatedSettlementError(
      'SELF_APPROVAL_FORBIDDEN',
      'requester cannot review their own simulated settlement (four-eyes required)',
    );
  }
  const rationale = (input.rationale ?? '').trim();
  if (input.decision === 'reject' && rationale.length < 3) {
    throw new SimulatedSettlementError(
      'RATIONALE_REQUIRED',
      'a rejection rationale of at least 3 characters is required',
    );
  }

  const nextStatus: SettlementReviewStatus =
    input.decision === 'approve' ? 'approved' : 'rejected';

  const updated: SimulatedSettlement = Object.freeze({
    ...simulation,
    status: nextStatus,
    decision: Object.freeze({
      reviewerId,
      decision: input.decision,
      rationale,
      decidedAtMs: nowMs,
    }),
  });

  options.onEvent?.({
    event:
      nextStatus === 'approved'
        ? 'simulated_settlement.approved'
        : 'simulated_settlement.rejected',
    simulationId: updated.simulationId,
    tenantId: updated.tenantId,
    status: nextStatus,
    riskFlags: updated.riskFlags,
    actorId: reviewerId,
  });

  return updated;
}

export function expireSimulatedSettlement(
  simulation: SimulatedSettlement,
  nowMs: number,
  onEvent?: (event: SimulatedSettlementTelemetryEvent) => void,
): SimulatedSettlement {
  if (simulation.status !== 'pending_review' || nowMs <= simulation.expiresAtMs) {
    return simulation;
  }
  const expired: SimulatedSettlement = Object.freeze({
    ...simulation,
    status: 'expired',
  });
  onEvent?.({
    event: 'simulated_settlement.expired',
    simulationId: expired.simulationId,
    tenantId: expired.tenantId,
    status: 'expired',
    riskFlags: expired.riskFlags,
    actorId: 'system',
  });
  return expired;
}
