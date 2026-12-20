/**
 * Quota snapshot engine with graceful degradation (#1750).
 *
 * Reads live tenant quota utilization with bounded timeouts, a circuit breaker,
 * stale-cache fallback (`stale_cache`), and a deterministic conservative
 * fallback (`conservative_fallback`) when upstream quota telemetry is
 * unreachable. Emits structured JSON log events, metric counters, and trace
 * hooks for every evaluation.
 */

export type QuotaBucketStatus = 'ok' | 'warning' | 'exceeded';
export type QuotaDegradationMode = 'live' | 'stale_cache' | 'conservative_fallback';

export interface QuotaBucketInput {
  metric: string;
  limit: number;
  used: number;
  warningRatio?: number;
}

export interface QuotaBucketSnapshot {
  metric: string;
  limit: number;
  used: number;
  remaining: number;
  utilizationRatio: number;
  status: QuotaBucketStatus;
}

export interface QuotaSnapshot {
  version: 1;
  tenantId: string;
  capturedAtMs: number;
  windowStartMs: number;
  windowEndMs: number;
  degradationMode: QuotaDegradationMode;
  staleAgeMs: number;
  degradedReason?: string;
  buckets: readonly QuotaBucketSnapshot[];
}

export interface QuotaProviderResult {
  windowStartMs: number;
  windowEndMs: number;
  buckets: readonly QuotaBucketInput[];
}

export interface QuotaSnapshotTelemetryEvent {
  event:
    | 'quota_snapshot.live'
    | 'quota_snapshot.degraded'
    | 'quota_snapshot.circuit_open'
    | 'quota_snapshot.circuit_closed';
  tenantId: string;
  traceId?: string;
  degradationMode: QuotaDegradationMode;
  durationMs: number;
  staleAgeMs: number;
  reason?: string;
}

export interface QuotaSnapshotCounters {
  liveHits: number;
  staleCacheHits: number;
  conservativeFallbacks: number;
  upstreamErrors: number;
  circuitOpens: number;
}

export type QuotaSnapshotErrorCode = 'INVALID_TENANT' | 'INVALID_BUCKET' | 'INVALID_WINDOW';

export class QuotaSnapshotError extends Error {
  readonly code: QuotaSnapshotErrorCode;

  constructor(code: QuotaSnapshotErrorCode, message: string) {
    super(message);
    this.name = 'QuotaSnapshotError';
    this.code = code;
  }
}

export interface QuotaSnapshotServiceOptions {
  fetchLive: (tenantId: string, signal?: AbortSignal) => Promise<QuotaProviderResult>;
  conservativeBuckets?: readonly QuotaBucketInput[];
  timeoutMs?: number;
  maxStaleAgeMs?: number;
  failureThreshold?: number;
  circuitCooldownMs?: number;
  now?: () => number;
  onEvent?: (event: QuotaSnapshotTelemetryEvent) => void;
  onTrace?: (span: {
    name: string;
    traceId?: string;
    durationMs: number;
    attributes: Record<string, string | number | boolean>;
  }) => void;
}

const TENANT_ID_PATTERN = /^[A-Za-z0-9._-]{2,64}$/;
const METRIC_PATTERN = /^[a-z0-9._-]{2,64}$/;
const DEFAULT_WARNING_RATIO = 0.8;
const DEFAULT_TIMEOUT_MS = 1_500;
const DEFAULT_MAX_STALE_AGE_MS = 5 * 60_000;
const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_CIRCUIT_COOLDOWN_MS = 30_000;
const DEFAULT_WINDOW_MS = 60 * 60_000;

export const DEFAULT_CONSERVATIVE_BUCKETS: readonly QuotaBucketInput[] = Object.freeze([
  { metric: 'api.requests', limit: 60, used: 0, warningRatio: 0.75 },
  { metric: 'payments.volume_minor', limit: 100_000, used: 0, warningRatio: 0.75 },
]);

export function assertValidTenantId(tenantId: string): string {
  if (typeof tenantId !== 'string' || !TENANT_ID_PATTERN.test(tenantId.trim())) {
    throw new QuotaSnapshotError(
      'INVALID_TENANT',
      'tenantId must be 2-64 alphanumeric, dot, underscore, or hyphen characters',
    );
  }
  return tenantId.trim();
}

export function normalizeQuotaBucket(input: QuotaBucketInput): QuotaBucketSnapshot {
  if (typeof input.metric !== 'string' || !METRIC_PATTERN.test(input.metric)) {
    throw new QuotaSnapshotError(
      'INVALID_BUCKET',
      `invalid quota metric "${String(input.metric)}"`,
    );
  }
  if (!Number.isFinite(input.limit) || input.limit <= 0) {
    throw new QuotaSnapshotError('INVALID_BUCKET', `limit for ${input.metric} must be > 0`);
  }
  if (!Number.isFinite(input.used) || input.used < 0) {
    throw new QuotaSnapshotError('INVALID_BUCKET', `used for ${input.metric} must be >= 0`);
  }
  const warningRatio = input.warningRatio ?? DEFAULT_WARNING_RATIO;
  if (!Number.isFinite(warningRatio) || warningRatio <= 0 || warningRatio >= 1) {
    throw new QuotaSnapshotError(
      'INVALID_BUCKET',
      `warningRatio for ${input.metric} must be strictly between 0 and 1`,
    );
  }

  const remaining = Math.max(0, input.limit - input.used);
  const utilizationRatio = Number(Math.min(1, input.used / input.limit).toFixed(4));
  const status: QuotaBucketStatus =
    input.used >= input.limit ? 'exceeded' : utilizationRatio >= warningRatio ? 'warning' : 'ok';

  return Object.freeze({
    metric: input.metric,
    limit: input.limit,
    used: input.used,
    remaining,
    utilizationRatio,
    status,
  });
}

function validateWindow(windowStartMs: number, windowEndMs: number): void {
  if (!Number.isFinite(windowStartMs) || !Number.isFinite(windowEndMs) || windowEndMs <= windowStartMs) {
    throw new QuotaSnapshotError('INVALID_WINDOW', 'windowEndMs must be strictly greater than windowStartMs');
  }
}

export class QuotaSnapshotService {
  private readonly fetchLive: QuotaSnapshotServiceOptions['fetchLive'];
  private readonly conservativeBuckets: readonly QuotaBucketSnapshot[];
  private readonly timeoutMs: number;
  private readonly maxStaleAgeMs: number;
  private readonly failureThreshold: number;
  private readonly circuitCooldownMs: number;
  private readonly now: () => number;
  private readonly onEvent?: QuotaSnapshotServiceOptions['onEvent'];
  private readonly onTrace?: QuotaSnapshotServiceOptions['onTrace'];

  private readonly cache = new Map<string, QuotaSnapshot>();
  private consecutiveFailures = 0;
  private circuitOpenUntilMs = 0;
  private readonly counters: QuotaSnapshotCounters = {
    liveHits: 0,
    staleCacheHits: 0,
    conservativeFallbacks: 0,
    upstreamErrors: 0,
    circuitOpens: 0,
  };

  constructor(options: QuotaSnapshotServiceOptions) {
    this.fetchLive = options.fetchLive;
    this.conservativeBuckets = Object.freeze(
      (options.conservativeBuckets ?? DEFAULT_CONSERVATIVE_BUCKETS).map(normalizeQuotaBucket),
    );
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxStaleAgeMs = options.maxStaleAgeMs ?? DEFAULT_MAX_STALE_AGE_MS;
    this.failureThreshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.circuitCooldownMs = options.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
    this.onTrace = options.onTrace;
  }

  getCounters(): Readonly<QuotaSnapshotCounters> {
    return Object.freeze({ ...this.counters });
  }

  isCircuitOpen(): boolean {
    return this.now() < this.circuitOpenUntilMs;
  }

  async getSnapshot(tenantId: string, options: { traceId?: string } = {}): Promise<QuotaSnapshot> {
    const safeTenant = assertValidTenantId(tenantId);
    const startedMs = this.now();

    if (this.isCircuitOpen()) {
      return this.degrade(safeTenant, startedMs, 'circuit_open', options.traceId);
    }

    try {
      const result = await this.fetchWithTimeout(safeTenant);
      validateWindow(result.windowStartMs, result.windowEndMs);
      const buckets = Object.freeze(result.buckets.map(normalizeQuotaBucket));
      const capturedAtMs = this.now();

      const wasFailing = this.consecutiveFailures > 0 || this.circuitOpenUntilMs > 0;
      this.consecutiveFailures = 0;
      this.circuitOpenUntilMs = 0;

      const snapshot: QuotaSnapshot = Object.freeze({
        version: 1,
        tenantId: safeTenant,
        capturedAtMs,
        windowStartMs: result.windowStartMs,
        windowEndMs: result.windowEndMs,
        degradationMode: 'live',
        staleAgeMs: 0,
        buckets,
      });

      this.cache.set(safeTenant, snapshot);
      this.counters.liveHits += 1;

      const durationMs = Math.max(0, capturedAtMs - startedMs);
      if (wasFailing) {
        this.emitEvent({
          event: 'quota_snapshot.circuit_closed',
          tenantId: safeTenant,
          traceId: options.traceId,
          degradationMode: 'live',
          durationMs,
          staleAgeMs: 0,
        });
      }
      this.emitEvent({
        event: 'quota_snapshot.live',
        tenantId: safeTenant,
        traceId: options.traceId,
        degradationMode: 'live',
        durationMs,
        staleAgeMs: 0,
      });
      this.emitTrace('quota_snapshot.get', durationMs, options.traceId, {
        tenantId: safeTenant,
        degradationMode: 'live',
        bucketCount: buckets.length,
        degraded: false,
      });

      return snapshot;
    } catch (error) {
      this.counters.upstreamErrors += 1;
      this.consecutiveFailures += 1;
      const reason = error instanceof Error ? error.message : String(error);

      if (this.consecutiveFailures >= this.failureThreshold) {
        this.circuitOpenUntilMs = this.now() + this.circuitCooldownMs;
        this.counters.circuitOpens += 1;
        this.emitEvent({
          event: 'quota_snapshot.circuit_open',
          tenantId: safeTenant,
          traceId: options.traceId,
          degradationMode: 'stale_cache',
          durationMs: Math.max(0, this.now() - startedMs),
          staleAgeMs: 0,
          reason,
        });
      }

      return this.degrade(safeTenant, startedMs, reason, options.traceId);
    }
  }

  private async fetchWithTimeout(tenantId: string): Promise<QuotaProviderResult> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`quota upstream timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
    });

    try {
      return await Promise.race([this.fetchLive(tenantId, controller.signal), timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private degrade(
    tenantId: string,
    startedMs: number,
    reason: string,
    traceId?: string,
  ): QuotaSnapshot {
    const nowMs = this.now();
    const durationMs = Math.max(0, nowMs - startedMs);
    const cached = this.cache.get(tenantId);

    if (cached && nowMs - cached.capturedAtMs <= this.maxStaleAgeMs) {
      const staleAgeMs = Math.max(0, nowMs - cached.capturedAtMs);
      this.counters.staleCacheHits += 1;
      const degraded: QuotaSnapshot = Object.freeze({
        ...cached,
        degradationMode: 'stale_cache',
        staleAgeMs,
        degradedReason: reason,
      });
      this.emitEvent({
        event: 'quota_snapshot.degraded',
        tenantId,
        traceId,
        degradationMode: 'stale_cache',
        durationMs,
        staleAgeMs,
        reason,
      });
      this.emitTrace('quota_snapshot.get', durationMs, traceId, {
        tenantId,
        degradationMode: 'stale_cache',
        staleAgeMs,
        degraded: true,
      });
      return degraded;
    }

    this.counters.conservativeFallbacks += 1;
    const fallback: QuotaSnapshot = Object.freeze({
      version: 1,
      tenantId,
      capturedAtMs: nowMs,
      windowStartMs: nowMs,
      windowEndMs: nowMs + DEFAULT_WINDOW_MS,
      degradationMode: 'conservative_fallback',
      staleAgeMs: 0,
      degradedReason: reason,
      buckets: this.conservativeBuckets,
    });

    this.emitEvent({
      event: 'quota_snapshot.degraded',
      tenantId,
      traceId,
      degradationMode: 'conservative_fallback',
      durationMs,
      staleAgeMs: 0,
      reason,
    });
    this.emitTrace('quota_snapshot.get', durationMs, traceId, {
      tenantId,
      degradationMode: 'conservative_fallback',
      staleAgeMs: 0,
      degraded: true,
    });
    return fallback;
  }

  private emitEvent(event: QuotaSnapshotTelemetryEvent): void {
    this.onEvent?.(event);
  }

  private emitTrace(
    name: string,
    durationMs: number,
    traceId: string | undefined,
    attributes: Record<string, string | number | boolean>,
  ): void {
    this.onTrace?.({ name, traceId, durationMs, attributes });
  }
}
