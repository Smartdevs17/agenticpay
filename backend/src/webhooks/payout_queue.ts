/**
 * Folded Payout Queue Webhook Handler — Issue #1790
 *
 * Mirrors the shared `#![no_std]` Rust crate (`contracts/batch_payout/payout_queue`)
 * so contract-side and webhook-side payout validation, lifecycle state transitions,
 * staleness expiration, and batch folding share one canonical specification.
 */

import { logger } from '../utils/logger.js';

/** Maximum allowed age for a queued payout before it is considered stale (24 hours). */
export const MAX_PAYOUT_AGE_SECONDS = 24 * 60 * 60;

/** Maximum allowed future schedule horizon (7 days). */
export const MAX_FUTURE_SCHEDULE_SECONDS = 7 * 24 * 60 * 60;

/** Clock skew tolerance for past scheduled timestamps (5 minutes). */
export const CLOCK_SKEW_TOLERANCE_SECONDS = 300;

/** Default maximum capacity for an in-memory folded payout queue. */
export const DEFAULT_QUEUE_CAPACITY = 64;

export type PayoutStatus =
  | 'queued'
  | 'processing'
  | 'settled'
  | 'failed'
  | 'expired'
  | 'cancelled';

export type PayoutWebhookEventType =
  | 'payout.enqueued'
  | 'payout.processing'
  | 'payout.settled'
  | 'payout.failed'
  | 'payout.expired'
  | 'payout.cancelled';

export type PayoutQueueErrorCode =
  | 'EMPTY_ID'
  | 'EMPTY_BATCH_ID'
  | 'EMPTY_RECIPIENT_ID'
  | 'INVALID_CREATED_AT'
  | 'INVALID_SCHEDULED_FOR'
  | 'NON_POSITIVE_AMOUNT'
  | 'STALE_PAYOUT'
  | 'SCHEDULED_IN_PAST'
  | 'SCHEDULED_TOO_FAR_IN_FUTURE'
  | 'DUPLICATE_PAYOUT_ID'
  | 'QUEUE_FULL'
  | 'PAYOUT_NOT_FOUND'
  | 'INVALID_STATUS_TRANSITION';

export class PayoutQueueWebhookError extends Error {
  constructor(
    message: string,
    readonly code: PayoutQueueErrorCode,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'PayoutQueueWebhookError';
  }
}

export interface PayoutPolicy {
  maxPayoutAgeSeconds: number;
  maxFutureScheduleSeconds: number;
  clockSkewToleranceSeconds: number;
}

export const STANDARD_PAYOUT_POLICY: Readonly<PayoutPolicy> = Object.freeze({
  maxPayoutAgeSeconds: MAX_PAYOUT_AGE_SECONDS,
  maxFutureScheduleSeconds: MAX_FUTURE_SCHEDULE_SECONDS,
  clockSkewToleranceSeconds: CLOCK_SKEW_TOLERANCE_SECONDS,
});

export interface PayoutQueueEntry {
  id: string;
  batchId: string;
  recipientId: string;
  amount: number;
  createdAt: number;
  scheduledFor: number;
  status: PayoutStatus;
}

export interface PayoutWebhookEvent {
  eventId: string;
  type: PayoutWebhookEventType;
  occurredAt: number;
  payout: {
    id: string;
    batchId?: string;
    recipientId?: string;
    amount?: number;
    createdAt?: number;
    scheduledFor?: number;
  };
}

export interface QueueFoldSummary {
  totalCount: number;
  queuedCount: number;
  processingCount: number;
  settledCount: number;
  failedCount: number;
  expiredCount: number;
  cancelledCount: number;
  readyCount: number;
  staleQueuedCount: number;
  totalAmount: number;
  queuedAmount: number;
  settledAmount: number;
}

export interface PayoutQueueTelemetrySnapshot {
  enqueued: number;
  transitioned: number;
  rejected: number;
  duplicates: number;
  expired: number;
  folded: number;
}

export interface PayoutQueueObservabilityHooks {
  onMetric?: (name: string, value: number, tags?: Record<string, string>) => void;
  onTraceSpan?: (spanName: string, attributes: Record<string, unknown>) => void;
  onAuditEvent?: (eventName: string, payload: Record<string, unknown>) => void;
}

export interface PayoutWebhookResult {
  outcome: 'applied' | 'duplicate';
  payout: PayoutQueueEntry;
  previousStatus?: PayoutStatus;
}

const ALLOWED_TRANSITIONS: Record<PayoutStatus, readonly PayoutStatus[]> = {
  queued: ['processing', 'expired', 'cancelled'],
  processing: ['settled', 'failed'],
  settled: [],
  failed: [],
  expired: [],
  cancelled: [],
};

const EVENT_TO_TARGET_STATUS: Record<Exclude<PayoutWebhookEventType, 'payout.enqueued'>, PayoutStatus> = {
  'payout.processing': 'processing',
  'payout.settled': 'settled',
  'payout.failed': 'failed',
  'payout.expired': 'expired',
  'payout.cancelled': 'cancelled',
};

/** Returns true when `status` is terminal and accepts no further transitions. */
export function isTerminalPayoutStatus(status: PayoutStatus): boolean {
  return ALLOWED_TRANSITIONS[status].length === 0;
}

/** Explicit transition guard mirroring `contracts/batch_payout/payout_queue`. */
export function canTransitionPayoutStatus(from: PayoutStatus, to: PayoutStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function isPayoutStale(
  createdAt: number,
  now: number,
  policy: PayoutPolicy = STANDARD_PAYOUT_POLICY,
): boolean {
  return now - createdAt > policy.maxPayoutAgeSeconds;
}

export function isPayoutScheduledInPast(
  scheduledFor: number,
  now: number,
  policy: PayoutPolicy = STANDARD_PAYOUT_POLICY,
): boolean {
  return scheduledFor < now - policy.clockSkewToleranceSeconds;
}

export function isPayoutScheduledTooFar(
  scheduledFor: number,
  now: number,
  policy: PayoutPolicy = STANDARD_PAYOUT_POLICY,
): boolean {
  return scheduledFor > now + policy.maxFutureScheduleSeconds;
}

export function isPayoutReadyForExecution(
  entry: PayoutQueueEntry,
  now: number,
  policy: PayoutPolicy = STANDARD_PAYOUT_POLICY,
): boolean {
  return (
    entry.status === 'queued' &&
    !isPayoutStale(entry.createdAt, now, policy) &&
    entry.scheduledFor <= now
  );
}

/**
 * Validates an incoming payout payload against the canonical policy.
 * Throws `PayoutQueueWebhookError` with a deterministic error code on failure.
 */
export function validatePayoutInput(
  input: Record<string, unknown>,
  now: number = Math.floor(Date.now() / 1000),
  policy: PayoutPolicy = STANDARD_PAYOUT_POLICY,
): PayoutQueueEntry {
  const id = input.id;
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new PayoutQueueWebhookError('Invalid payout ID', 'EMPTY_ID');
  }

  const batchId = input.batchId;
  if (typeof batchId !== 'string' || batchId.trim().length === 0) {
    throw new PayoutQueueWebhookError('Invalid batch ID', 'EMPTY_BATCH_ID');
  }

  const recipientId = input.recipientId;
  if (typeof recipientId !== 'string' || recipientId.trim().length === 0) {
    throw new PayoutQueueWebhookError('Invalid recipient ID', 'EMPTY_RECIPIENT_ID');
  }

  const createdAt = input.createdAt;
  if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt < 0) {
    throw new PayoutQueueWebhookError('Invalid creation timestamp', 'INVALID_CREATED_AT');
  }

  const scheduledFor = input.scheduledFor;
  if (typeof scheduledFor !== 'number' || !Number.isSafeInteger(scheduledFor) || scheduledFor < 0) {
    throw new PayoutQueueWebhookError('Invalid scheduled timestamp', 'INVALID_SCHEDULED_FOR');
  }

  const amount = input.amount;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    throw new PayoutQueueWebhookError('Invalid payout amount', 'NON_POSITIVE_AMOUNT');
  }

  if (isPayoutStale(createdAt, now, policy)) {
    throw new PayoutQueueWebhookError('Payout is too old to process', 'STALE_PAYOUT', {
      payoutId: id,
      ageSeconds: now - createdAt,
      maxAgeSeconds: policy.maxPayoutAgeSeconds,
    });
  }

  if (isPayoutScheduledInPast(scheduledFor, now, policy)) {
    throw new PayoutQueueWebhookError(
      'Payout has an invalid schedule time (scheduled in the past)',
      'SCHEDULED_IN_PAST',
      { payoutId: id, scheduledFor, now },
    );
  }

  if (isPayoutScheduledTooFar(scheduledFor, now, policy)) {
    throw new PayoutQueueWebhookError(
      'Payout schedule time exceeds maximum future limit',
      'SCHEDULED_TOO_FAR_IN_FUTURE',
      { payoutId: id, scheduledFor, now },
    );
  }

  return {
    id,
    batchId,
    recipientId,
    amount,
    createdAt,
    scheduledFor,
    status: 'queued',
  };
}

/**
 * Folds an iterable of payout queue entries into a deterministic `QueueFoldSummary`
 * matching `payout_queue::fold_payout_slice` in the Rust `#![no_std]` crate.
 */
export function foldPayoutQueueSummary(
  entries: Iterable<PayoutQueueEntry>,
  now: number = Math.floor(Date.now() / 1000),
  policy: PayoutPolicy = STANDARD_PAYOUT_POLICY,
): QueueFoldSummary {
  const summary: QueueFoldSummary = {
    totalCount: 0,
    queuedCount: 0,
    processingCount: 0,
    settledCount: 0,
    failedCount: 0,
    expiredCount: 0,
    cancelledCount: 0,
    readyCount: 0,
    staleQueuedCount: 0,
    totalAmount: 0,
    queuedAmount: 0,
    settledAmount: 0,
  };

  for (const entry of entries) {
    summary.totalCount += 1;
    summary.totalAmount += entry.amount;

    switch (entry.status) {
      case 'queued':
        summary.queuedCount += 1;
        summary.queuedAmount += entry.amount;
        if (isPayoutStale(entry.createdAt, now, policy)) {
          summary.staleQueuedCount += 1;
        } else if (entry.scheduledFor <= now) {
          summary.readyCount += 1;
        }
        break;
      case 'processing':
        summary.processingCount += 1;
        break;
      case 'settled':
        summary.settledCount += 1;
        summary.settledAmount += entry.amount;
        break;
      case 'failed':
        summary.failedCount += 1;
        break;
      case 'expired':
        summary.expiredCount += 1;
        break;
      case 'cancelled':
        summary.cancelledCount += 1;
        break;
    }
  }

  return summary;
}

/**
 * Stateful webhook coordinator backed by the canonical payout queue rules
 * with idempotency tracking and structured observability hooks.
 */
export class PayoutQueueWebhookHandler {
  private readonly entries = new Map<string, PayoutQueueEntry>();
  private readonly processedEventIds = new Set<string>();
  private readonly policy: PayoutPolicy;
  private readonly capacity: number;
  private readonly hooks: PayoutQueueObservabilityHooks;
  private readonly telemetry: PayoutQueueTelemetrySnapshot = {
    enqueued: 0,
    transitioned: 0,
    rejected: 0,
    duplicates: 0,
    expired: 0,
    folded: 0,
  };

  constructor(options?: {
    policy?: PayoutPolicy;
    capacity?: number;
    hooks?: PayoutQueueObservabilityHooks;
  }) {
    this.policy = options?.policy ?? STANDARD_PAYOUT_POLICY;
    this.capacity = options?.capacity ?? DEFAULT_QUEUE_CAPACITY;
    this.hooks = options?.hooks ?? {};
  }

  getEntry(payoutId: string): PayoutQueueEntry | undefined {
    const found = this.entries.get(payoutId);
    return found ? { ...found } : undefined;
  }

  getTelemetry(): PayoutQueueTelemetrySnapshot {
    return { ...this.telemetry };
  }

  /**
   * Processes a payout queue webhook event with idempotent duplicate detection,
   * strict validation, explicit transition guards, and observability hooks.
   */
  handleWebhookEvent(
    event: PayoutWebhookEvent,
    now: number = Math.floor(Date.now() / 1000),
  ): PayoutWebhookResult {
    this.hooks.onTraceSpan?.('payout_queue.webhook.handle', {
      eventId: event.eventId,
      eventType: event.type,
      payoutId: event.payout?.id,
    });

    if (this.processedEventIds.has(event.eventId)) {
      const existing = this.entries.get(event.payout.id);
      if (existing) {
        this.telemetry.duplicates += 1;
        this.hooks.onMetric?.('payout_queue.webhook.duplicate', 1, { type: event.type });
        logger.info('Ignoring duplicate payout webhook event', {
          eventId: event.eventId,
          payoutId: event.payout.id,
          eventType: event.type,
        });
        return { outcome: 'duplicate', payout: { ...existing } };
      }
    }

    try {
      if (event.type === 'payout.enqueued') {
        if (this.entries.size >= this.capacity) {
          throw new PayoutQueueWebhookError('Payout queue capacity exceeded', 'QUEUE_FULL', {
            capacity: this.capacity,
          });
        }
        if (this.entries.has(event.payout.id)) {
          throw new PayoutQueueWebhookError('Duplicate payout ID', 'DUPLICATE_PAYOUT_ID', {
            payoutId: event.payout.id,
          });
        }

        const validated = validatePayoutInput(event.payout, now, this.policy);
        this.entries.set(validated.id, validated);
        this.processedEventIds.add(event.eventId);
        this.telemetry.enqueued += 1;

        this.hooks.onMetric?.('payout_queue.enqueued', 1, { batchId: validated.batchId });
        this.hooks.onAuditEvent?.('payout.enqueued', {
          eventId: event.eventId,
          payoutId: validated.id,
          batchId: validated.batchId,
          amount: validated.amount,
        });
        logger.info('Enqueued payout from webhook', {
          eventId: event.eventId,
          payoutId: validated.id,
          batchId: validated.batchId,
          amount: validated.amount,
        });

        return { outcome: 'applied', payout: { ...validated } };
      }

      const targetStatus = EVENT_TO_TARGET_STATUS[event.type];
      const existing = this.entries.get(event.payout.id);
      if (!existing) {
        throw new PayoutQueueWebhookError('Payout not found in queue', 'PAYOUT_NOT_FOUND', {
          payoutId: event.payout.id,
        });
      }

      if (!canTransitionPayoutStatus(existing.status, targetStatus)) {
        throw new PayoutQueueWebhookError(
          `Invalid payout status transition from ${existing.status} to ${targetStatus}`,
          'INVALID_STATUS_TRANSITION',
          { payoutId: existing.id, from: existing.status, to: targetStatus },
        );
      }

      const previousStatus = existing.status;
      existing.status = targetStatus;
      this.processedEventIds.add(event.eventId);
      this.telemetry.transitioned += 1;

      this.hooks.onMetric?.('payout_queue.transitioned', 1, {
        from: previousStatus,
        to: targetStatus,
      });
      this.hooks.onAuditEvent?.(event.type, {
        eventId: event.eventId,
        payoutId: existing.id,
        from: previousStatus,
        to: targetStatus,
      });
      logger.info('Transitioned payout status from webhook', {
        eventId: event.eventId,
        payoutId: existing.id,
        from: previousStatus,
        to: targetStatus,
      });

      return { outcome: 'applied', payout: { ...existing }, previousStatus };
    } catch (error) {
      this.telemetry.rejected += 1;
      const code = error instanceof PayoutQueueWebhookError ? error.code : 'UNKNOWN';
      this.hooks.onMetric?.('payout_queue.rejected', 1, { code, type: event.type });
      logger.warn('Rejected payout webhook event', {
        eventId: event.eventId,
        eventType: event.type,
        payoutId: event.payout?.id,
        code,
      });
      throw error;
    }
  }

  /** Transitions all stale `queued` entries into `expired` and returns expired IDs. */
  expireStalePayouts(now: number = Math.floor(Date.now() / 1000)): string[] {
    const expiredIds: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.status === 'queued' && isPayoutStale(entry.createdAt, now, this.policy)) {
        entry.status = 'expired';
        expiredIds.push(entry.id);
      }
    }
    if (expiredIds.length > 0) {
      this.telemetry.expired += expiredIds.length;
      this.hooks.onMetric?.('payout_queue.expired', expiredIds.length);
      logger.warn('Expired stale queued payouts', {
        expiredCount: expiredIds.length,
        expiredIds,
      });
    }
    return expiredIds;
  }

  /** Claims up to `limit` ready `queued` payouts into `processing`. */
  claimReadyPayouts(now: number = Math.floor(Date.now() / 1000), limit: number = this.capacity): PayoutQueueEntry[] {
    const claimed: PayoutQueueEntry[] = [];
    for (const entry of this.entries.values()) {
      if (claimed.length >= limit) break;
      if (isPayoutReadyForExecution(entry, now, this.policy)) {
        entry.status = 'processing';
        claimed.push({ ...entry });
      }
    }
    if (claimed.length > 0) {
      this.telemetry.transitioned += claimed.length;
      this.hooks.onMetric?.('payout_queue.claimed', claimed.length);
    }
    return claimed;
  }

  /** Folds the current queue state into a deterministic summary. */
  foldSummary(now: number = Math.floor(Date.now() / 1000)): QueueFoldSummary {
    this.telemetry.folded += 1;
    const summary = foldPayoutQueueSummary(this.entries.values(), now, this.policy);
    this.hooks.onMetric?.('payout_queue.fold.total_count', summary.totalCount);
    return summary;
  }
}
