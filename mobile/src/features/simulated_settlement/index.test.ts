import { describe, expect, it } from 'vitest';
import {
  applySettlementReviewDecision,
  expireSimulatedSettlement,
  SimulatedSettlementError,
  simulateSettlement,
  type SimulatedSettlementTelemetryEvent,
} from './index';

describe('mobile simulated settlement with HITL review (#1758)', () => {
  it('auto-approves low-risk settlements with exact bigint fee math', () => {
    const events: SimulatedSettlementTelemetryEvent[] = [];
    const sim = simulateSettlement(
      {
        simulationId: 'sim-1',
        tenantId: 'tenant-1',
        requestedBy: 'user-a',
        beneficiaryId: 'ben-1',
        currency: 'USD',
        grossAmountMinor: '25000',
        feeBps: 150, // 1.50% -> 375
      },
      { now: () => 1_700_000_000_000, onEvent: (e) => events.push(e) },
    );

    expect(sim.status).toBe('auto_approved');
    expect(sim.requiresHumanReview).toBe(false);
    expect(sim.feeAmountMinor).toBe('375');
    expect(sim.netAmountMinor).toBe('24625');
    expect(events[0].event).toBe('simulated_settlement.auto_approved');
  });

  it('requires HITL review on risk triggers and enforces four-eyes separation and rejection rationale', () => {
    const events: SimulatedSettlementTelemetryEvent[] = [];
    const now = 1_700_000_000_000;
    const pending = simulateSettlement(
      {
        simulationId: 'sim-high',
        tenantId: 'tenant-1',
        requestedBy: 'alice',
        beneficiaryId: 'ben-new',
        currency: 'EUR',
        grossAmountMinor: '250000',
        feeBps: 50,
        crossBorder: true,
        firstTimeBeneficiary: true,
      },
      { now: () => now, onEvent: (e) => events.push(e) },
    );

    expect(pending.status).toBe('pending_review');
    expect(pending.riskFlags).toEqual(['high_amount', 'cross_border', 'first_time_beneficiary']);

    // Self-approval is forbidden
    expect(() =>
      applySettlementReviewDecision(
        pending,
        { reviewerId: 'alice', decision: 'approve' },
        { now: () => now + 1_000 },
      ),
    ).toThrow(SimulatedSettlementError);

    // Rejection requires a rationale
    expect(() =>
      applySettlementReviewDecision(
        pending,
        { reviewerId: 'bob', decision: 'reject', rationale: '' },
        { now: () => now + 1_000 },
      ),
    ).toThrow(/rationale/i);

    const approved = applySettlementReviewDecision(
      pending,
      { reviewerId: 'bob', decision: 'approve', rationale: 'Verified invoice & beneficiary KYC' },
      { now: () => now + 5_000, onEvent: (e) => events.push(e) },
    );
    expect(approved.status).toBe('approved');
    expect(approved.decision?.reviewerId).toBe('bob');

    // Terminal state rejects duplicate decisions
    expect(() =>
      applySettlementReviewDecision(approved, { reviewerId: 'carol', decision: 'reject', rationale: 'late' }),
    ).toThrow(/terminal state/);
  });

  it('prevents approval after expiry and transitions pending simulations to expired', () => {
    const start = 1_700_000_000_000;
    const pending = simulateSettlement(
      {
        simulationId: 'sim-exp',
        tenantId: 'tenant-1',
        requestedBy: 'alice',
        beneficiaryId: 'ben-1',
        currency: 'USD',
        grossAmountMinor: '500000',
        feeBps: 100,
        reviewTtlMs: 60_000,
      },
      { now: () => start },
    );

    expect(() =>
      applySettlementReviewDecision(
        pending,
        { reviewerId: 'bob', decision: 'approve' },
        { now: () => start + 61_000 },
      ),
    ).toThrow(/expired/);

    const expired = expireSimulatedSettlement(pending, start + 61_000);
    expect(expired.status).toBe('expired');
  });
});
