import { describe, expect, it } from 'vitest';
import {
  InMemorySubscriptionPlanRetryStore,
  SubscriptionPlanRetryScheduler,
  type SubscriptionRetryEvent,
} from './index.js';

describe('SubscriptionPlanRetryScheduler (#1740)', () => {
  it('persists scheduled retries, lists due items, and marks exhausted plans as paused', async () => {
    let now = 1_700_000_000;
    const events: SubscriptionRetryEvent[] = [];
    const store = new InMemorySubscriptionPlanRetryStore();
    const scheduler = new SubscriptionPlanRetryScheduler({
      store,
      now: () => now,
      onEvent: (e) => events.push(e),
    });

    const first = await scheduler.recordFailure({
      planId: 'plan_alpha',
      planStatus: 'active',
      errorCode: 'GATEWAY_TIMEOUT',
      policy: { maxAttempts: 2, initialDelaySeconds: 120, maxDelaySeconds: 600 },
    });

    expect(first.status).toBe('scheduled');
    expect(first.nextRetryAt).toBe(1_700_000_120);

    // Not due yet
    expect(await scheduler.listDueRetries()).toHaveLength(0);

    // Advance clock past nextRetryAt
    now += 120;
    const due = await scheduler.listDueRetries();
    expect(due).toHaveLength(1);
    expect(due[0].planId).toBe('plan_alpha');

    // Second failure reaches maxAttempts=2 -> exhausted & paused
    const second = await scheduler.recordFailure({
      planId: 'plan_alpha',
      planStatus: 'active',
      errorCode: 'GATEWAY_TIMEOUT',
    });
    expect(second.status).toBe('exhausted');
    expect(second.planStatus).toBe('paused');
    expect(events.map((e) => e.type)).toEqual([
      'subscription_plan.retry_scheduled',
      'subscription_plan.retry_exhausted',
    ]);
  });

  it('marks scheduled retry as succeeded when payment recovers', async () => {
    const scheduler = new SubscriptionPlanRetryScheduler({ now: () => 5000 });
    await scheduler.recordFailure({
      planId: 'plan_beta',
      planStatus: 'active',
      errorCode: 'TEMPORARY_HOLD',
    });
    const recovered = await scheduler.recordSuccess('plan_beta');
    expect(recovered?.status).toBe('succeeded');
    expect(recovered?.nextRetryAt).toBeNull();
  });
});
