import {
  getCachedSubscriptionPlan,
  subscriptionPlanMetrics,
  type SubscriptionPlan,
} from '../../services/subscription_plan';

/**
 * Route handler for fetching a subscription plan using schema-aware caching (#1799).
 */
export function handleGetSubscriptionPlan(planId: string, schemaVersion = 1): {
  plan: SubscriptionPlan;
  metrics: { hits: number; misses: number };
} {
  const plan = getCachedSubscriptionPlan(planId, schemaVersion, () => ({
    id: planId,
    tier: 'standard',
    amountCents: 1900,
    interval: 'month',
    schemaVersion,
  }));

  return {
    plan,
    metrics: { ...subscriptionPlanMetrics },
  };
}
