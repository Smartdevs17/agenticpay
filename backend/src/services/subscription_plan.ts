/**
 * Schema-aware subscription plan cache service (#1799).
 */

export interface SubscriptionPlan {
  id: string;
  tier: string;
  amountCents: number;
  interval: 'month' | 'year';
  schemaVersion: number;
}

interface CacheEntry {
  encoded: string;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 60_000;
const planCache = new Map<string, CacheEntry>();

export const subscriptionPlanMetrics = {
  hits: 0,
  misses: 0,
};

function cacheKey(planId: string, schemaVersion: number): string {
  return `v${schemaVersion}:${planId}`;
}

export function encodeSubscriptionPlan(plan: SubscriptionPlan): string {
  return JSON.stringify([plan.schemaVersion, plan.id, plan.tier, plan.amountCents, plan.interval]);
}

export function decodeSubscriptionPlan(raw: string, expectedSchema: number): SubscriptionPlan | null {
  try {
    const parsed = JSON.parse(raw) as [number, string, string, number, 'month' | 'year'];
    if (!Array.isArray(parsed) || parsed[0] !== expectedSchema) {
      return null;
    }
    return {
      schemaVersion: parsed[0],
      id: parsed[1],
      tier: parsed[2],
      amountCents: parsed[3],
      interval: parsed[4],
    };
  } catch {
    return null;
  }
}

export function getCachedSubscriptionPlan(
  planId: string,
  schemaVersion: number,
  loader: () => SubscriptionPlan,
  ttlMs: number = DEFAULT_TTL_MS,
): SubscriptionPlan {
  const key = cacheKey(planId, schemaVersion);
  const now = Date.now();
  const entry = planCache.get(key);
  if (entry && entry.expiresAt > now) {
    const decoded = decodeSubscriptionPlan(entry.encoded, schemaVersion);
    if (decoded) {
      subscriptionPlanMetrics.hits += 1;
      return decoded;
    }
  }

  subscriptionPlanMetrics.misses += 1;
  const plan = loader();
  planCache.set(key, {
    encoded: encodeSubscriptionPlan(plan),
    expiresAt: now + ttlMs,
  });
  return plan;
}

export function invalidateSubscriptionPlanCache(planId?: string): void {
  if (!planId) {
    planCache.clear();
    return;
  }
  for (const key of planCache.keys()) {
    if (key.endsWith(`:${planId}`)) {
      planCache.delete(key);
    }
  }
}
