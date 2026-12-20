/**
 * Developer portal human-in-the-loop (HITL) review queue for simulated settlements (#1758).
 */

import {
  applySettlementReviewDecision,
  expireSimulatedSettlement,
  type SimulatedSettlement,
  type SimulatedSettlementTelemetryEvent,
} from '../../mobile/src/features/simulated_settlement';

export interface ReviewQueueSummary {
  readonly pendingCount: number;
  readonly approvedCount: number;
  readonly rejectedCount: number;
  readonly expiredCount: number;
}

export class SimulatedSettlementReviewQueue {
  private readonly items = new Map<string, SimulatedSettlement>();
  private readonly now: () => number;
  private readonly onEvent?: (event: SimulatedSettlementTelemetryEvent) => void;

  constructor(
    options: {
      now?: () => number;
      onEvent?: (event: SimulatedSettlementTelemetryEvent) => void;
    } = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
  }

  enqueue(simulation: SimulatedSettlement): void {
    this.items.set(simulation.simulationId, simulation);
  }

  get(simulationId: string): SimulatedSettlement | undefined {
    const item = this.items.get(simulationId);
    if (!item) return undefined;
    const refreshed = expireSimulatedSettlement(item, this.now(), this.onEvent);
    if (refreshed !== item) this.items.set(simulationId, refreshed);
    return refreshed;
  }

  /** Pending reviews ordered by soonest expiry first. */
  listPending(): readonly SimulatedSettlement[] {
    const nowMs = this.now();
    const pending: SimulatedSettlement[] = [];
    for (const [id, item] of this.items.entries()) {
      const refreshed = expireSimulatedSettlement(item, nowMs, this.onEvent);
      if (refreshed !== item) this.items.set(id, refreshed);
      if (refreshed.status === 'pending_review') {
        pending.push(refreshed);
      }
    }
    pending.sort((a, b) => a.expiresAtMs - b.expiresAtMs || a.simulationId.localeCompare(b.simulationId));
    return Object.freeze(pending);
  }

  decide(
    simulationId: string,
    input: { reviewerId: string; decision: 'approve' | 'reject'; rationale?: string },
  ): SimulatedSettlement {
    const current = this.get(simulationId);
    if (!current) {
      throw new Error(`Simulated settlement "${simulationId}" not found in review queue`);
    }
    const updated = applySettlementReviewDecision(current, input, {
      now: this.now,
      onEvent: this.onEvent,
    });
    this.items.set(simulationId, updated);
    return updated;
  }

  summary(): ReviewQueueSummary {
    const nowMs = this.now();
    let pendingCount = 0;
    let approvedCount = 0;
    let rejectedCount = 0;
    let expiredCount = 0;

    for (const [id, item] of this.items.entries()) {
      const refreshed = expireSimulatedSettlement(item, nowMs, this.onEvent);
      if (refreshed !== item) this.items.set(id, refreshed);
      if (refreshed.status === 'pending_review') pendingCount += 1;
      else if (refreshed.status === 'approved' || refreshed.status === 'auto_approved') approvedCount += 1;
      else if (refreshed.status === 'rejected') rejectedCount += 1;
      else if (refreshed.status === 'expired') expiredCount += 1;
    }

    return Object.freeze({ pendingCount, approvedCount, rejectedCount, expiredCount });
  }
}
