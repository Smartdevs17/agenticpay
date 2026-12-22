export type AlertSeverity = 'info' | 'warning' | 'critical';
export type AlertStatus = 'active' | 'acknowledged' | 'dismissed' | 'expired';
export type AlertDeliveryMode = 'live' | 'degraded_cache' | 'fallback_only';

export interface InAppAlert {
  id: string;
  tenantId: string;
  severity: AlertSeverity;
  title: string;
  message: string;
  dedupeKey?: string;
  actionUrl?: string;
  status: AlertStatus;
  createdAtMs: number;
  expiresAtMs?: number;
  acknowledgedAtMs?: number;
  dismissedAtMs?: number;
  source: 'primary' | 'fallback';
}

export interface PublishAlertInput {
  id?: string;
  tenantId: string;
  severity: AlertSeverity;
  title: string;
  message: string;
  dedupeKey?: string;
  actionUrl?: string;
  ttlMs?: number;
}

export interface PrimaryAlertTransport {
  publish(alert: InAppAlert): Promise<void>;
  listActive(tenantId: string): Promise<InAppAlert[]>;
  updateStatus(tenantId: string, alertId: string, status: AlertStatus): Promise<void>;
}

export interface AlertTelemetryEvent {
  type:
    | 'alert_published'
    | 'alert_deduplicated'
    | 'alert_evicted'
    | 'alert_status_updated'
    | 'transport_degraded'
    | 'transport_recovered'
    | 'fallback_served';
  tenantId: string;
  alertId?: string;
  mode: AlertDeliveryMode;
  reason?: string;
  timestampMs: number;
}

export interface AlertMetricsSnapshot {
  published: number;
  deduplicated: number;
  evicted: number;
  degradedFallbacks: number;
  transportFailures: number;
  recoveries: number;
}

export interface InAppAlertServiceOptions {
  /** Primary remote/DB transport. When absent or failing, degrades gracefully to local cache. */
  primary?: PrimaryAlertTransport;
  /** Consecutive primary failures before tripping into fallback_only mode. Default: 2. */
  failureThreshold?: number;
  /** Cooldown before probing the primary transport again. Default: 15_000ms. */
  cooldownMs?: number;
  /** Max alerts retained per tenant in the fallback buffer. Default: 50. */
  maxAlertsPerTenant?: number;
  /** Clock provider for deterministic testing. */
  clock?: () => number;
  /** Structured observability hook. */
  onEvent?: (event: AlertTelemetryEvent) => void;
}

export interface AlertFeedResponse {
  tenantId: string;
  mode: AlertDeliveryMode;
  degradedReason?: string;
  alerts: InAppAlert[];
}

const SEVERITY_RANK: Record<AlertSeverity, number> = {
  critical: 3,
  warning: 2,
  info: 1,
};

function sanitizeActionUrl(url?: string): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (trimmed.startsWith('/') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  throw new RangeError('actionUrl must be a relative path starting with "/" or an "https://" URL');
}

export class InAppAlertService {
  private readonly primary?: PrimaryAlertTransport;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly maxAlertsPerTenant: number;
  private readonly clock: () => number;
  private readonly onEvent?: (event: AlertTelemetryEvent) => void;

  private readonly fallbackByTenant = new Map<string, InAppAlert[]>();
  private consecutiveFailures = 0;
  private mode: AlertDeliveryMode = 'live';
  private degradedUntilMs = 0;
  private lastError?: string;
  private seq = 0;

  private readonly metrics: AlertMetricsSnapshot = {
    published: 0,
    deduplicated: 0,
    evicted: 0,
    degradedFallbacks: 0,
    transportFailures: 0,
    recoveries: 0,
  };

  constructor(options: InAppAlertServiceOptions = {}) {
    this.primary = options.primary;
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 2);
    this.cooldownMs = Math.max(100, options.cooldownMs ?? 15_000);
    this.maxAlertsPerTenant = Math.max(1, options.maxAlertsPerTenant ?? 50);
    this.clock = options.clock ?? (() => Date.now());
    this.onEvent = options.onEvent;
    if (!this.primary) {
      this.mode = 'fallback_only';
    }
  }

  getMode(): AlertDeliveryMode {
    if (!this.primary) return 'fallback_only';
    if (this.mode === 'fallback_only' && this.clock() >= this.degradedUntilMs) {
      return 'degraded_cache';
    }
    return this.mode;
  }

  getMetrics(): AlertMetricsSnapshot {
    return { ...this.metrics };
  }

  async publish(input: PublishAlertInput): Promise<{ alert: InAppAlert; deduplicated: boolean; mode: AlertDeliveryMode }> {
    if (!input.tenantId?.trim()) {
      throw new RangeError('tenantId is required');
    }
    if (!input.title?.trim() || !input.message?.trim()) {
      throw new RangeError('title and message are required');
    }
    if (input.ttlMs !== undefined && (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0)) {
      throw new RangeError('ttlMs must be a positive finite number');
    }
    const safeUrl = sanitizeActionUrl(input.actionUrl);
    const now = this.clock();

    // Check active dedupe in local cache first so repeated bursts never amplify load
    this.pruneExpired(input.tenantId, now);
    const existingList = this.fallbackByTenant.get(input.tenantId) ?? [];
    if (input.dedupeKey) {
      const existing = existingList.find(
        (a) => a.dedupeKey === input.dedupeKey && a.status === 'active'
      );
      if (existing) {
        this.metrics.deduplicated += 1;
        this.emit({
          type: 'alert_deduplicated',
          tenantId: input.tenantId,
          alertId: existing.id,
          mode: this.getMode(),
        });
        return { alert: existing, deduplicated: true, mode: this.getMode() };
      }
    }

    const alert: InAppAlert = {
      id: input.id ?? `alert_${now}_${++this.seq}`,
      tenantId: input.tenantId,
      severity: input.severity,
      title: input.title.trim(),
      message: input.message.trim(),
      dedupeKey: input.dedupeKey,
      actionUrl: safeUrl,
      status: 'active',
      createdAtMs: now,
      expiresAtMs: input.ttlMs !== undefined ? now + input.ttlMs : undefined,
      source: 'primary',
    };

    if (this.shouldAttemptPrimary(now)) {
      try {
        await this.primary!.publish(alert);
        this.recordPrimarySuccess(input.tenantId);
      } catch (err) {
        alert.source = 'fallback';
        this.recordPrimaryFailure(input.tenantId, err);
      }
    } else {
      alert.source = 'fallback';
      this.metrics.degradedFallbacks += 1;
    }

    this.storeInFallback(alert);
    this.metrics.published += 1;
    this.emit({
      type: 'alert_published',
      tenantId: input.tenantId,
      alertId: alert.id,
      mode: this.getMode(),
    });

    return { alert, deduplicated: false, mode: this.getMode() };
  }

  async listActive(tenantId: string): Promise<AlertFeedResponse> {
    if (!tenantId?.trim()) {
      throw new RangeError('tenantId is required');
    }
    const now = this.clock();
    this.pruneExpired(tenantId, now);

    if (this.shouldAttemptPrimary(now)) {
      try {
        const primaryAlerts = await this.primary!.listActive(tenantId);
        this.recordPrimarySuccess(tenantId);
        const filtered = primaryAlerts.filter(
          (a) => a.status === 'active' && (a.expiresAtMs === undefined || a.expiresAtMs > now)
        );
        // Merge any fallback-only unsynced alerts not yet present in primary
        const knownIds = new Set(filtered.map((a) => a.id));
        const localOnly = (this.fallbackByTenant.get(tenantId) ?? []).filter(
          (a) => a.source === 'fallback' && a.status === 'active' && !knownIds.has(a.id)
        );
        const combined = this.sortAlerts([...filtered, ...localOnly]);
        this.fallbackByTenant.set(tenantId, combined.slice(0, this.maxAlertsPerTenant));
        return {
          tenantId,
          mode: 'live',
          alerts: combined,
        };
      } catch (err) {
        this.recordPrimaryFailure(tenantId, err);
      }
    } else {
      this.metrics.degradedFallbacks += 1;
    }

    const fallbackAlerts = this.sortAlerts(
      (this.fallbackByTenant.get(tenantId) ?? []).filter((a) => a.status === 'active')
    );
    this.emit({
      type: 'fallback_served',
      tenantId,
      mode: this.getMode(),
      reason: this.lastError ?? 'primary unavailable',
    });
    return {
      tenantId,
      mode: this.getMode(),
      degradedReason: this.lastError ?? 'Primary alert service unavailable; serving cached alerts',
      alerts: fallbackAlerts,
    };
  }

  async updateStatus(
    tenantId: string,
    alertId: string,
    status: 'acknowledged' | 'dismissed'
  ): Promise<{ updated: boolean; mode: AlertDeliveryMode }> {
    const now = this.clock();
    const list = this.fallbackByTenant.get(tenantId) ?? [];
    const target = list.find((a) => a.id === alertId);
    if (target) {
      target.status = status;
      if (status === 'acknowledged') target.acknowledgedAtMs = now;
      if (status === 'dismissed') target.dismissedAtMs = now;
    }

    if (this.shouldAttemptPrimary(now)) {
      try {
        await this.primary!.updateStatus(tenantId, alertId, status);
        this.recordPrimarySuccess(tenantId);
      } catch (err) {
        this.recordPrimaryFailure(tenantId, err);
      }
    } else {
      this.metrics.degradedFallbacks += 1;
    }

    this.emit({
      type: 'alert_status_updated',
      tenantId,
      alertId,
      mode: this.getMode(),
    });
    return { updated: target !== undefined, mode: this.getMode() };
  }

  private shouldAttemptPrimary(now: number): boolean {
    if (!this.primary) return false;
    if (this.mode === 'fallback_only' && now < this.degradedUntilMs) {
      return false;
    }
    return true;
  }

  private recordPrimarySuccess(tenantId: string): void {
    const wasDegraded = this.mode !== 'live' || this.consecutiveFailures > 0;
    this.consecutiveFailures = 0;
    this.mode = 'live';
    this.lastError = undefined;
    if (wasDegraded) {
      this.metrics.recoveries += 1;
      this.emit({
        type: 'transport_recovered',
        tenantId,
        mode: 'live',
      });
    }
  }

  private recordPrimaryFailure(tenantId: string, err: unknown): void {
    this.consecutiveFailures += 1;
    this.metrics.transportFailures += 1;
    this.metrics.degradedFallbacks += 1;
    this.lastError = err instanceof Error ? err.message : String(err);

    if (this.consecutiveFailures >= this.failureThreshold) {
      this.mode = 'fallback_only';
      this.degradedUntilMs = this.clock() + this.cooldownMs;
    } else {
      this.mode = 'degraded_cache';
    }

    this.emit({
      type: 'transport_degraded',
      tenantId,
      mode: this.mode,
      reason: this.lastError,
    });
  }

  private storeInFallback(alert: InAppAlert): void {
    const list = this.fallbackByTenant.get(alert.tenantId) ?? [];
    list.push(alert);
    while (list.length > this.maxAlertsPerTenant) {
      // Evict lowest severity first, oldest first within the same severity
      let evictIdx = 0;
      for (let i = 1; i < list.length; i++) {
        const cur = list[i];
        const best = list[evictIdx];
        if (
          SEVERITY_RANK[cur.severity] < SEVERITY_RANK[best.severity] ||
          (SEVERITY_RANK[cur.severity] === SEVERITY_RANK[best.severity] &&
            cur.createdAtMs < best.createdAtMs)
        ) {
          evictIdx = i;
        }
      }
      const [evicted] = list.splice(evictIdx, 1);
      this.metrics.evicted += 1;
      this.emit({
        type: 'alert_evicted',
        tenantId: alert.tenantId,
        alertId: evicted.id,
        mode: this.getMode(),
      });
    }
    this.fallbackByTenant.set(alert.tenantId, this.sortAlerts(list));
  }

  private pruneExpired(tenantId: string, now: number): void {
    const list = this.fallbackByTenant.get(tenantId);
    if (!list) return;
    for (const a of list) {
      if (a.status === 'active' && a.expiresAtMs !== undefined && a.expiresAtMs <= now) {
        a.status = 'expired';
      }
    }
  }

  private sortAlerts(alerts: InAppAlert[]): InAppAlert[] {
    return [...alerts].sort((a, b) => {
      const rankDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
      if (rankDiff !== 0) return rankDiff;
      return b.createdAtMs - a.createdAtMs;
    });
  }

  private emit(event: Omit<AlertTelemetryEvent, 'timestampMs'>): void {
    this.onEvent?.({
      ...event,
      timestampMs: this.clock(),
    });
  }
}
