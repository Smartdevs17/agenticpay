import { describe, expect, it } from 'vitest';
import { simulateSettlement } from '../../mobile/src/features/simulated_settlement';
import { SimulatedSettlementReviewQueue } from './simulated_settlement';

describe('developer portal simulated settlement review queue (#1758)', () => {
  it('orders pending reviews by soonest expiry, processes decisions, and sweeps expired items', () => {
    let now = 1_700_000_000_000;
    const queue = new SimulatedSettlementReviewQueue({ now: () => now });

    const later = simulateSettlement(
      {
        simulationId: 'sim-later',
        tenantId: 't1',
        requestedBy: 'alice',
        beneficiaryId: 'b1',
        currency: 'USD',
        grossAmountMinor: '200000',
        feeBps: 50,
        reviewTtlMs: 300_000,
      },
      { now: () => now },
    );
    const urgent = simulateSettlement(
      {
        simulationId: 'sim-urgent',
        tenantId: 't1',
        requestedBy: 'alice',
        beneficiaryId: 'b2',
        currency: 'USD',
        grossAmountMinor: '200000',
        feeBps: 50,
        reviewTtlMs: 60_000,
      },
      { now: () => now },
    );

    queue.enqueue(later);
    queue.enqueue(urgent);

    expect(queue.listPending().map((s) => s.simulationId)).toEqual(['sim-urgent', 'sim-later']);

    const rejected = queue.decide('sim-later', {
      reviewerId: 'reviewer-1',
      decision: 'reject',
      rationale: 'Beneficiary bank mismatch',
    });
    expect(rejected.status).toBe('rejected');

    now += 65_000; // sim-urgent expires
    expect(queue.listPending()).toHaveLength(0);
    expect(queue.summary()).toEqual({
      pendingCount: 0,
      approvedCount: 0,
      rejectedCount: 1,
      expiredCount: 1,
    });
  });
});
