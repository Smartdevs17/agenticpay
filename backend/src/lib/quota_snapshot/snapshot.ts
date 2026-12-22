import type { QuotaConfig, QuotaUsage } from '../../services/quota.js';
import {
  NEAR_LIMIT_RATIO,
  QUOTA_SNAPSHOT_VERSION,
  ProviderQuotaSchema,
  type ProviderQuota,
  type QuotaSnapshot,
  type QuotaStatus,
  type QuotaWindow,
} from './schema.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** What a snapshot reads. `QuotaService` satisfies it. */
export interface QuotaSnapshotSource {
  listProviders(): string[];
  getUsage(providerId: string): QuotaUsage | undefined;
  getQuotaConfig(providerId: string): QuotaConfig | undefined;
}

/**
 * A window whose period has passed is reported as reset, the way
 * `QuotaService` treats it on the next request, without mutating the service.
 */
function windowAt(used: number, limit: number, lastReset: number, periodMs: number, now: number): QuotaWindow {
  const elapsed = now - lastReset > periodMs;
  const effectiveUsed = elapsed ? 0 : Math.max(0, Math.trunc(used));
  const resetsAt = elapsed ? now + periodMs : lastReset + periodMs;
  return {
    used: effectiveUsed,
    limit,
    remaining: Math.max(0, limit - effectiveUsed),
    resetsAt: new Date(resetsAt).toISOString(),
  };
}

function statusOf(...windows: QuotaWindow[]): QuotaStatus {
  if (windows.some((w) => w.remaining === 0)) return 'exhausted';
  if (windows.some((w) => w.used >= w.limit * NEAR_LIMIT_RATIO)) return 'near_limit';
  return 'ok';
}

/** Builds a snapshot of every available provider's quota at `now` (milliseconds). */
export function buildQuotaSnapshot(source: QuotaSnapshotSource, now: number): QuotaSnapshot {
  const providers: ProviderQuota[] = [];
  const unavailableProviders = new Set<string>();
  let degraded = false;
  const markUnavailable = (providerId: string) => {
    degraded = true;
    if (providerId.length > 0 && providerId.length <= 64) unavailableProviders.add(providerId);
  };

  for (const providerId of [...new Set(source.listProviders())].sort()) {
    try {
      const config = source.getQuotaConfig(providerId);
      const usage = source.getUsage(providerId);
      if (!config || !usage) {
        markUnavailable(providerId);
        continue;
      }
      const hourly = windowAt(usage.hourlyCount, config.maxRequestsPerHour, usage.lastResetHour, HOUR_MS, now);
      const daily = windowAt(usage.dailyCount, config.maxRequestsPerDay, usage.lastResetDay, DAY_MS, now);
      const burstLimit = Math.max(0, Math.trunc(config.burstLimit));
      const hourElapsed = now - usage.lastResetHour > HOUR_MS;
      const burstRemaining = hourElapsed ? burstLimit : Math.min(burstLimit, Math.max(0, Math.trunc(usage.burstRemaining)));
      const parsed = ProviderQuotaSchema.safeParse({
        providerId,
        hourly,
        daily,
        burst: { remaining: burstRemaining, limit: burstLimit },
        status: statusOf(hourly, daily),
      });
      if (!parsed.success) {
        markUnavailable(providerId);
        continue;
      }
      providers.push(parsed.data);
    } catch {
      markUnavailable(providerId);
    }
  }

  const snapshot: QuotaSnapshot = {
    version: QUOTA_SNAPSHOT_VERSION,
    generatedAt: new Date(now).toISOString(),
    providers,
  };
  if (degraded) {
    snapshot.degraded = true;
    if (unavailableProviders.size > 0) {
      snapshot.unavailableProviders = [...unavailableProviders].sort();
    }
  }
  return snapshot;
}
