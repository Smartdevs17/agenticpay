import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeChargebackResumePlan,
  formatChargebackCheckpointSummary,
  type ChargebackProgressCheckpoint,
} from './index.ts';

describe('developer-portal chargeback_record (#1735)', () => {
  const baseCheckpoint: ChargebackProgressCheckpoint = {
    recordId: 'rec_101',
    chargebackId: 'cb_101',
    status: 'collecting',
    nextSequence: 2,
    collected: ['receipt'],
    missing: ['delivery_proof'],
    ready: false,
    resumableUntil: 2000,
    version: 2,
  };

  it('computes a resumable plan while collecting and before expiry', () => {
    const plan = computeChargebackResumePlan(baseCheckpoint, 1500);
    assert.equal(plan.canResume, true);
    assert.equal(plan.nextSequence, 2);
    assert.deepEqual(plan.remainingSteps, ['delivery_proof']);
    assert.equal(plan.completionPercent, 50);

    const summary = formatChargebackCheckpointSummary(baseCheckpoint, 1500);
    assert.match(summary, /50% complete, resume at sequence 2/);
  });

  it('marks expired or submitted checkpoints as non-resumable', () => {
    const expiredPlan = computeChargebackResumePlan(baseCheckpoint, 2500);
    assert.equal(expiredPlan.canResume, false);
    assert.equal(expiredPlan.reason, 'expired');

    const submittedPlan = computeChargebackResumePlan(
      { ...baseCheckpoint, status: 'submitted', missing: [], ready: true },
      1500,
    );
    assert.equal(submittedPlan.canResume, false);
    assert.equal(submittedPlan.reason, 'already_submitted');
    assert.equal(submittedPlan.completionPercent, 100);
  });
});
