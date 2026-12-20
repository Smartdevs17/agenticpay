/**
 * Sliding-window rate limiter with partial-failure batch semantics (#1731).
 *
 * Agent SDK callers often evaluate rate-limit budgets for multiple actions or
 * tenants in one batch. Each item is evaluated independently:
 *
 * - Allowed items consume their cost and return `status: 'allowed'` with
 *   remaining quota and reset timestamp.
 * - Exhausted buckets return `status: 'throttled'` with `retryAfterSeconds`.
 * - Backing-store errors for an individual key do NOT abort sibling keys:
 *   depending on `onStoreError` (`'fail_closed'` default vs `'fail_open'`),
 *   the failing key returns `status: 'degraded'` (`retryable: true`) or
 *   `status: 'allowed'` (`degraded: true`), while healthy keys proceed normally.
 * - Batch responses carry `outcome` (`allowed` `200`, `partial_failure` `207`,
 *   `throttled` `429`, `degraded` `503`) and exact `retryableItemIds`.
 */

export const MAX_RATE_LIMIT_BATCH_SIZE = 100;

export type RateLimitStoreErrorMode = 'fail_closed' | 'fail_open';

export interface RateLimitPolicy {
  /** Window duration in milliseconds (must be >= 1000). */
  windowMs: number;
  /** Maximum total cost permitted per key within the sliding window. */
  limit: number;
  /** How individual store failures behave (default `'fail_closed'`). */
  onStoreError?: RateLimitStoreErrorMode;
}

export interface RateLimitBatchItem {
  itemId: string;
  key: string;
  /** Cost units to consume (default 1). */
  cost?: number;
}

export type RateLimitItemStatus = 'allowed' | 'throttled' | 'degraded' | 'invalid';

export interface RateLimitItemOutcome {
  itemId: string;
  key: string;
  status: RateLimitItemStatus;
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Unix epoch milliseconds when the oldest entry expires or window resets. */
  resetAt: number;
  retryAfterSeconds: number;
  retryable: boolean;
  degraded?: boolean;
  errorCode?: 'INVALID_ITEM' | 'RATE_LIMIT_EXCEEDED' | 'STORE_UNAVAILABLE';
  errorMessage?: string;
}

export type RateLimitBatchOutcome = 'allowed' | 'partial_failure' | 'throttled' | 'degraded';

export interface RateLimitBatchResult {
  outcome: RateLimitBatchOutcome;
  httpStatus: 200 | 207 | 429 | 503;
  totalCount: number;
  allowedCount: number;
  throttledCount: number;
  degradedCount: number;
  invalidCount: number;
  retryableItemIds: string[];
  results: RateLimitItemOutcome[];
}

export interface WindowConsumeResult {
  allowed: boolean;
  used: number;
  remaining: number;
  resetAt: number;
}

export interface RateLimitWindowStore {
  consume(key: string, cost: number, limit: number, windowMs: number, nowMs: number): Promise<WindowConsumeResult>;
  inspect(key: string, limit: number, windowMs: number, nowMs: number): Promise<{ used: number; remaining: number; resetAt: number }>;
}

interface HitEntry {
  timestamp: number;
  cost: number;
}

export class InMemoryRateLimitWindowStore implements RateLimitWindowStore {
  private readonly buckets = new Map<string, HitEntry[]>();

  private prune(key: string, windowMs: number, nowMs: number): HitEntry[] {
    const cutoff = nowMs - windowMs;
    const entries = (this.buckets.get(key) ?? []).filter((e) => e.timestamp > cutoff);
    if (entries.length === 0) this.buckets.delete(key);
    else this.buckets.set(key, entries);
    return entries;
  }

  async consume(
    key: string,
    cost: number,
    limit: number,
    windowMs: number,
    nowMs: number,
  ): Promise<WindowConsumeResult> {
    const entries = this.prune(key, windowMs, nowMs);
    const used = entries.reduce((sum, e) => sum + e.cost, 0);
    const oldestTs = entries[0]?.timestamp ?? nowMs;
    const resetAt = oldestTs + windowMs;

    if (used + cost > limit) {
      return {
        allowed: false,
        used,
        remaining: Math.max(0, limit - used),
        resetAt,
      };
    }

    entries.push({ timestamp: nowMs, cost });
    this.buckets.set(key, entries);
    const nextUsed = used + cost;
    return {
      allowed: true,
      used: nextUsed,
      remaining: Math.max(0, limit - nextUsed),
      resetAt: (entries[0]?.timestamp ?? nowMs) + windowMs,
    };
  }

  async inspect(
    key: string,
    limit: number,
    windowMs: number,
    nowMs: number,
  ): Promise<{ used: number; remaining: number; resetAt: number }> {
    const entries = this.prune(key, windowMs, nowMs);
    const used = entries.reduce((sum, e) => sum + e.cost, 0);
    const resetAt = (entries[0]?.timestamp ?? nowMs) + windowMs;
    return { used, remaining: Math.max(0, limit - used), resetAt };
  }
}

export interface RateLimitWindowEvents {
  emit(event: string, fields: Record<string, unknown>): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createRateLimitWindowEvents(
  write: (line: string) => void = (line) => console.info(line),
): RateLimitWindowEvents {
  const counters = new Map<string, number>();
  return {
    emit(event, fields) {
      counters.set(event, (counters.get(event) ?? 0) + 1);
      try {
        write(JSON.stringify({ service: 'rate-limit-window', event, ...fields }));
      } catch {
        // Telemetry failures must never disrupt rate limiting.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

const SAFE_KEY = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export class RateLimitWindowError extends Error {
  readonly code: 'INVALID_POLICY' | 'INVALID_BATCH';

  constructor(code: 'INVALID_POLICY' | 'INVALID_BATCH', message: string) {
    super(message);
    this.name = 'RateLimitWindowError';
    this.code = code;
  }
}

export function validateRateLimitPolicy(policy: RateLimitPolicy): void {
  if (!Number.isSafeInteger(policy.windowMs) || policy.windowMs < 1_000) {
    throw new RateLimitWindowError('INVALID_POLICY', 'windowMs must be an integer >= 1000');
  }
  if (!Number.isSafeInteger(policy.limit) || policy.limit < 1) {
    throw new RateLimitWindowError('INVALID_POLICY', 'limit must be an integer >= 1');
  }
}

export class SlidingRateLimitWindow {
  readonly store: RateLimitWindowStore;
  readonly policy: Required<RateLimitPolicy>;
  readonly events: RateLimitWindowEvents;
  private readonly nowMs: () => number;

  constructor(options: {
    policy: RateLimitPolicy;
    store?: RateLimitWindowStore;
    events?: RateLimitWindowEvents;
    nowMs?: () => number;
  }) {
    validateRateLimitPolicy(options.policy);
    this.policy = {
      windowMs: options.policy.windowMs,
      limit: options.policy.limit,
      onStoreError: options.policy.onStoreError ?? 'fail_closed',
    };
    this.store = options.store ?? new InMemoryRateLimitWindowStore();
    this.events = options.events ?? createRateLimitWindowEvents(() => {});
    this.nowMs = options.nowMs ?? Date.now;
  }

  async evaluateBatch(
    items: readonly RateLimitBatchItem[],
    correlationId?: string,
  ): Promise<RateLimitBatchResult> {
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_RATE_LIMIT_BATCH_SIZE) {
      throw new RateLimitWindowError(
        'INVALID_BATCH',
        `batch must contain 1..${MAX_RATE_LIMIT_BATCH_SIZE} items`,
      );
    }

    const now = this.nowMs();
    const results: RateLimitItemOutcome[] = [];
    let allowedCount = 0;
    let throttledCount = 0;
    let degradedCount = 0;
    let invalidCount = 0;
    const retryableItemIds: string[] = [];

    for (const item of items) {
      const cost = item.cost ?? 1;
      if (
        !SAFE_KEY.test(item.itemId) ||
        !SAFE_KEY.test(item.key) ||
        !Number.isSafeInteger(cost) ||
        cost < 1 ||
        cost > this.policy.limit
      ) {
        invalidCount += 1;
        results.push({
          itemId: String(item.itemId ?? ''),
          key: String(item.key ?? ''),
          status: 'invalid',
          allowed: false,
          limit: this.policy.limit,
          remaining: 0,
          resetAt: now + this.policy.windowMs,
          retryAfterSeconds: 0,
          retryable: false,
          errorCode: 'INVALID_ITEM',
          errorMessage: 'invalid itemId, key, or cost out of range',
        });
        this.events.emit('rate_limit_window.invalid', { itemId: item.itemId, correlationId });
        continue;
      }

      try {
        const res = await this.store.consume(
          item.key,
          cost,
          this.policy.limit,
          this.policy.windowMs,
          now,
        );
        if (res.allowed) {
          allowedCount += 1;
          results.push({
            itemId: item.itemId,
            key: item.key,
            status: 'allowed',
            allowed: true,
            limit: this.policy.limit,
            remaining: res.remaining,
            resetAt: res.resetAt,
            retryAfterSeconds: 0,
            retryable: false,
          });
          this.events.emit('rate_limit_window.allowed', {
            itemId: item.itemId,
            key: item.key,
            remaining: res.remaining,
            correlationId,
          });
        } else {
          throttledCount += 1;
          retryableItemIds.push(item.itemId);
          const retryAfterSeconds = Math.max(1, Math.ceil((res.resetAt - now) / 1000));
          results.push({
            itemId: item.itemId,
            key: item.key,
            status: 'throttled',
            allowed: false,
            limit: this.policy.limit,
            remaining: res.remaining,
            resetAt: res.resetAt,
            retryAfterSeconds,
            retryable: true,
            errorCode: 'RATE_LIMIT_EXCEEDED',
            errorMessage: `rate limit of ${this.policy.limit} per ${this.policy.windowMs}ms exceeded`,
          });
          this.events.emit('rate_limit_window.throttled', {
            itemId: item.itemId,
            key: item.key,
            retryAfterSeconds,
            correlationId,
          });
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (this.policy.onStoreError === 'fail_open') {
          allowedCount += 1;
          results.push({
            itemId: item.itemId,
            key: item.key,
            status: 'allowed',
            allowed: true,
            degraded: true,
            limit: this.policy.limit,
            remaining: this.policy.limit,
            resetAt: now + this.policy.windowMs,
            retryAfterSeconds: 0,
            retryable: false,
          });
          this.events.emit('rate_limit_window.fail_open', {
            itemId: item.itemId,
            key: item.key,
            correlationId,
          });
        } else {
          degradedCount += 1;
          retryableItemIds.push(item.itemId);
          results.push({
            itemId: item.itemId,
            key: item.key,
            status: 'degraded',
            allowed: false,
            degraded: true,
            limit: this.policy.limit,
            remaining: 0,
            resetAt: now + this.policy.windowMs,
            retryAfterSeconds: 1,
            retryable: true,
            errorCode: 'STORE_UNAVAILABLE',
            errorMessage: msg,
          });
          this.events.emit('rate_limit_window.degraded', {
            itemId: item.itemId,
            key: item.key,
            correlationId,
          });
        }
      }
    }

    const totalCount = results.length;
    let outcome: RateLimitBatchOutcome;
    let httpStatus: 200 | 207 | 429 | 503;

    if (allowedCount === totalCount) {
      outcome = 'allowed';
      httpStatus = 200;
    } else if (allowedCount > 0) {
      outcome = 'partial_failure';
      httpStatus = 207;
    } else if (degradedCount === totalCount) {
      outcome = 'degraded';
      httpStatus = 503;
    } else {
      outcome = 'throttled';
      httpStatus = 429;
    }

    this.events.emit('rate_limit_window.batch_evaluated', {
      outcome,
      httpStatus,
      allowedCount,
      throttledCount,
      degradedCount,
      invalidCount,
      correlationId,
    });

    return {
      outcome,
      httpStatus,
      totalCount,
      allowedCount,
      throttledCount,
      degradedCount,
      invalidCount,
      retryableItemIds,
      results,
    };
  }

  async inspectKey(key: string): Promise<{ key: string; limit: number; used: number; remaining: number; resetAt: number }> {
    const now = this.nowMs();
    const state = await this.store.inspect(key, this.policy.limit, this.policy.windowMs, now);
    return { key, limit: this.policy.limit, ...state };
  }
}
