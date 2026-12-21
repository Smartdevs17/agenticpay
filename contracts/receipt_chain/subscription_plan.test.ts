import { describe, expect, it } from 'vitest';
import {
  completeSubscriptionRetry,
  computeNextRetryDelaySeconds,
  resolveSubscriptionRetryPolicy,
  scheduleSubscriptionRetry,
} from './subscription_plan.js';

describe('receipt_chain subscription_plan scheduled retries (#1740)', () => {
  it('computes bounded exponential backoff and exhausts at maxAttempts', () => {
    const policy = resolveSubscriptionRetryPolicy({
      maxAttempts: 3,
      initialDelaySeconds: 60,
      maxDelaySeconds: 180,
      backoffMultiplier: 2,
    });

    expect(computeNextRetryDelaySeconds(1, policy)).toBe(60);
    expect(computeNextRetryDelaySeconds(2, policy)).toBe(120);
    expect(computeNextRetryDelaySeconds(3, policy)).toBe(180);

    const first = scheduleSubscriptionRetry({
      planId: 'plan_1',
      planStatus: 'active',
      previousAttempt: 0,
      errorCode: 'INSUFFICIENT_FUNDS',
      now: 1000,
      policy,
    });
    expect(first.schedule.status).toBe('scheduled');
    expect(first.schedule.attempt).toBe(1);
    expect(first.schedule.nextRetryAt).toBe(1060);
    expect(first.nextPlanStatus).toBe('active');

    const exhausted = scheduleSubscriptionRetry({
      planId: 'plan_1',
      planStatus: 'active',
      previousAttempt: 2,
      errorCode: 'INSUFFICIENT_FUNDS',
      now: 2000,
      policy,
    });
    expect(exhausted.schedule.status).toBe('exhausted');
    expect(exhausted.schedule.nextRetryAt).toBeNull();
    expect(exhausted.nextPlanStatus).toBe('paused');
  });

  it('cancels retries for slashed or cancelled plans and marks succeeded on completion', () => {
    const cancelled = scheduleSubscriptionRetry({
      planId: 'plan_2',
      planStatus: 'slashed',
      previousAttempt: 0,
      errorCode: 'CARD_DECLINED',
      now: 1000,
    });
    expect(cancelled.schedule.status).toBe('cancelled');
    expect(cancelled.nextPlanStatus).toBe('slashed');

    const scheduled = scheduleSubscriptionRetry({
      planId: 'plan_3',
      planStatus: 'active',
      previousAttempt: 0,
      errorCode: 'NETWORK_ERROR',
      now: 1000,
    });
    const done = completeSubscriptionRetry(scheduled.schedule, 1400);
    expect(done.status).toBe('succeeded');
    expect(done.nextRetryAt).toBeNull();
  });
});
