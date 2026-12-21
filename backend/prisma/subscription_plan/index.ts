/**
 * Subscription plan scheduled retry persistence and runner (#1740).
 */
import {
  completeSubscriptionRetry,
  scheduleSubscriptionRetry,
  type SubscriptionPlanStatus,
  type SubscriptionRetryPolicy,
  type SubscriptionRetrySchedule,
} from '../../../contracts/receipt_chain/subscription_plan.js';

export interface SubscriptionPlanRetryRecord extends SubscriptionRetrySchedule {
  planStatus: SubscriptionPlanStatus;
  updatedAt: number;
}

export interface SubscriptionPlanRetryStore {
  get(planId: string): Promise<SubscriptionPlanRetryRecord | null>;
  upsert(record: SubscriptionPlanRetryRecord): Promise<void>;
  findDue(now: number, limit?: number): Promise<SubscriptionPlanRetryRecord[]>;
}

export class InMemorySubscriptionPlanRetryStore implements SubscriptionPlanRetryStore {
  private readonly records = new Map<string, SubscriptionPlanRetryRecord>();

  async get(planId: string): Promise<SubscriptionPlanRetryRecord | null> {
    const rec = this.records.get(planId);
    return rec ? { ...rec, policy: { ...rec.policy } } : null;
  }

  async upsert(record: SubscriptionPlanRetryRecord): Promise<void> {
    this.records.set(record.planId, { ...record, policy: { ...record.policy } });
  }

  async findDue(now: number, limit = 50): Promise<SubscriptionPlanRetryRecord[]> {
    const due: SubscriptionPlanRetryRecord[] = [];
    for (const rec of this.records.values()) {
      if (
        rec.status === 'scheduled' &&
        rec.nextRetryAt !== null &&
        rec.nextRetryAt <= now
      ) {
        due.push({ ...rec, policy: { ...rec.policy } });
      }
    }
    due.sort((a, b) => (a.nextRetryAt ?? 0) - (b.nextRetryAt ?? 0));
    return due.slice(0, limit);
  }
}

export interface SubscriptionRetryEvent {
  type:
    | 'subscription_plan.retry_scheduled'
    | 'subscription_plan.retry_succeeded'
    | 'subscription_plan.retry_exhausted'
    | 'subscription_plan.retry_cancelled';
  planId: string;
  attempt: number;
  nextRetryAt: number | null;
  errorCode?: string;
}

export type SubscriptionRetryEventSink = (event: SubscriptionRetryEvent) => void;

export interface SubscriptionPlanRetrySchedulerOptions {
  store?: SubscriptionPlanRetryStore;
  now?: () => number;
  onEvent?: SubscriptionRetryEventSink;
}

function emit(sink: SubscriptionRetryEventSink | undefined, event: SubscriptionRetryEvent): void {
  try {
    sink?.(event);
  } catch {
    // Observability must not break retry scheduling.
  }
}

export class SubscriptionPlanRetryScheduler {
  private readonly store: SubscriptionPlanRetryStore;
  private readonly now: () => number;
  private readonly onEvent?: SubscriptionRetryEventSink;

  constructor(options: SubscriptionPlanRetrySchedulerOptions = {}) {
    this.store = options.store ?? new InMemorySubscriptionPlanRetryStore();
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.onEvent = options.onEvent;
  }

  async recordFailure(input: {
    planId: string;
    planStatus: SubscriptionPlanStatus;
    errorCode: string;
    policy?: Partial<SubscriptionRetryPolicy>;
  }): Promise<SubscriptionPlanRetryRecord> {
    const ts = this.now();
    const existing = await this.store.get(input.planId);
    const previousAttempt =
      existing && (existing.status === 'scheduled' || existing.status === 'retrying')
        ? existing.attempt
        : 0;

    const outcome = scheduleSubscriptionRetry({
      planId: input.planId,
      planStatus: input.planStatus,
      previousAttempt,
      errorCode: input.errorCode,
      now: ts,
      policy: input.policy ?? existing?.policy,
    });

    const record: SubscriptionPlanRetryRecord = {
      ...outcome.schedule,
      planStatus: outcome.nextPlanStatus,
      updatedAt: ts,
    };

    await this.store.upsert(record);

    const eventType =
      record.status === 'exhausted'
        ? 'subscription_plan.retry_exhausted'
        : record.status === 'cancelled'
          ? 'subscription_plan.retry_cancelled'
          : 'subscription_plan.retry_scheduled';

    emit(this.onEvent, {
      type: eventType,
      planId: record.planId,
      attempt: record.attempt,
      nextRetryAt: record.nextRetryAt,
      errorCode: record.lastErrorCode,
    });

    return record;
  }

  async recordSuccess(planId: string): Promise<SubscriptionPlanRetryRecord | null> {
    const existing = await this.store.get(planId);
    if (!existing) return null;
    const ts = this.now();
    const completed = completeSubscriptionRetry(existing, ts);
    const record: SubscriptionPlanRetryRecord = {
      ...completed,
      planStatus: existing.planStatus,
      updatedAt: ts,
    };
    await this.store.upsert(record);
    emit(this.onEvent, {
      type: 'subscription_plan.retry_succeeded',
      planId,
      attempt: record.attempt,
      nextRetryAt: null,
    });
    return record;
  }

  async listDueRetries(limit = 50): Promise<SubscriptionPlanRetryRecord[]> {
    return this.store.findDue(this.now(), limit);
  }
}
