/**
 * Developer-portal helpers for chargeback record resumable progress (#1735).
 */

export type ChargebackProgressStatus = 'collecting' | 'submitted' | 'abandoned';

export interface ChargebackProgressCheckpoint {
  recordId: string;
  chargebackId: string;
  status: ChargebackProgressStatus;
  nextSequence: number;
  collected: string[];
  missing: string[];
  ready: boolean;
  resumableUntil: number;
  version: number;
}

export interface ChargebackResumePlan {
  canResume: boolean;
  reason?: 'already_submitted' | 'abandoned' | 'expired';
  nextSequence: number;
  remainingSteps: string[];
  completionPercent: number;
}

export function computeChargebackResumePlan(
  checkpoint: ChargebackProgressCheckpoint,
  nowSeconds: number,
): ChargebackResumePlan {
  const total = checkpoint.collected.length + checkpoint.missing.length;
  const completionPercent =
    total === 0 ? 100 : Math.round((checkpoint.collected.length / total) * 100);

  if (checkpoint.status === 'submitted') {
    return {
      canResume: false,
      reason: 'already_submitted',
      nextSequence: checkpoint.nextSequence,
      remainingSteps: [],
      completionPercent: 100,
    };
  }

  if (checkpoint.status === 'abandoned') {
    return {
      canResume: false,
      reason: 'abandoned',
      nextSequence: checkpoint.nextSequence,
      remainingSteps: [...checkpoint.missing],
      completionPercent,
    };
  }

  if (nowSeconds > checkpoint.resumableUntil) {
    return {
      canResume: false,
      reason: 'expired',
      nextSequence: checkpoint.nextSequence,
      remainingSteps: [...checkpoint.missing],
      completionPercent,
    };
  }

  return {
    canResume: true,
    nextSequence: checkpoint.nextSequence,
    remainingSteps: [...checkpoint.missing],
    completionPercent,
  };
}

export function formatChargebackCheckpointSummary(
  checkpoint: ChargebackProgressCheckpoint,
  nowSeconds: number,
): string {
  const plan = computeChargebackResumePlan(checkpoint, nowSeconds);
  if (!plan.canResume) {
    return `Record ${checkpoint.recordId} cannot resume (${plan.reason ?? 'closed'}).`;
  }
  if (checkpoint.ready) {
    return `Record ${checkpoint.recordId} is ready to submit at sequence ${plan.nextSequence}.`;
  }
  return `Record ${checkpoint.recordId}: ${plan.completionPercent}% complete, resume at sequence ${plan.nextSequence} (missing: ${plan.remainingSteps.join(', ')}).`;
}
