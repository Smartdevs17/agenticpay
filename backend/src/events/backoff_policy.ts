/**
 * Event retry job manifest and backoff planning (#1770).
 *
 * The manifest is the single source of truth for which event types are retried
 * and with which backoff policy. Each job names event type patterns and one
 * validated `BackoffPolicy` from `packages/agent-sdk/backoff_policy`.
 *
 * `planRetry` picks the first matching job for an event type and decides:
 *
 *   retry       attempts remain; delay and next attempt time are returned
 *   dead_letter attempts are spent; the event goes to the dead letter queue
 *   unmatched   no job handles this event type
 *
 * Every decision is logged as one structured `events.retry.*` line and counted.
 */
import {
  computeBackoffDelayMs,
  shouldRetry,
  validateBackoffPolicy,
  type BackoffPolicy,
} from '../../../packages/agent-sdk/backoff_policy/index';

export const RETRY_JOB_MANIFEST_VERSION = 1 as const;
export const MAX_RETRY_JOBS = 64;
export const MAX_EVENT_PATTERNS_PER_JOB = 32;

export interface RetryJobDefinition {
  id: string;
  /** Event type patterns: exact type or prefix ending in `.*`. */
  eventTypes: readonly string[];
  policy: BackoffPolicy;
}

export interface RetryJobManifest {
  version: typeof RETRY_JOB_MANIFEST_VERSION;
  jobs: readonly RetryJobDefinition[];
}

export type BackoffManifestErrorCode = 'INVALID_MANIFEST';

export class BackoffManifestError extends Error {
  readonly code: BackoffManifestErrorCode;

  constructor(message: string) {
    super(message);
    this.name = 'BackoffManifestError';
    this.code = 'INVALID_MANIFEST';
  }
}

const JOB_ID = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const EVENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}(\.\*)?$/;

/** Validate an untrusted manifest and return a normalised copy. */
export function parseRetryJobManifest(input: unknown): RetryJobManifest {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new BackoffManifestError('manifest must be an object');
  }
  const data = input as Record<string, unknown>;
  if (data.version !== RETRY_JOB_MANIFEST_VERSION) {
    throw new BackoffManifestError(`version must be ${RETRY_JOB_MANIFEST_VERSION}`);
  }
  if (!Array.isArray(data.jobs) || data.jobs.length === 0 || data.jobs.length > MAX_RETRY_JOBS) {
    throw new BackoffManifestError(`jobs must contain 1-${MAX_RETRY_JOBS} entries`);
  }
  const seen = new Set<string>();
  const jobs = data.jobs.map((job, index) => {
    if (typeof job !== 'object' || job === null || Array.isArray(job)) {
      throw new BackoffManifestError(`job ${index} must be an object`);
    }
    const candidate = job as Record<string, unknown>;
    if (typeof candidate.id !== 'string' || !JOB_ID.test(candidate.id)) {
      throw new BackoffManifestError(`job ${index} has an invalid id`);
    }
    if (seen.has(candidate.id)) throw new BackoffManifestError(`job id ${candidate.id} is duplicated`);
    seen.add(candidate.id);
    if (!Array.isArray(candidate.eventTypes) || candidate.eventTypes.length === 0 || candidate.eventTypes.length > MAX_EVENT_PATTERNS_PER_JOB) {
      throw new BackoffManifestError(`job ${candidate.id} needs 1-${MAX_EVENT_PATTERNS_PER_JOB} event types`);
    }
    for (const pattern of candidate.eventTypes) {
      if (typeof pattern !== 'string' || !EVENT_PATTERN.test(pattern)) {
        throw new BackoffManifestError(`job ${candidate.id} has an invalid event type pattern`);
      }
    }
    return {
      id: candidate.id,
      eventTypes: [...(candidate.eventTypes as string[])],
      policy: validateBackoffPolicy(candidate.policy),
    };
  });
  return { version: RETRY_JOB_MANIFEST_VERSION, jobs };
}

function matches(pattern: string, eventType: string): boolean {
  if (pattern.endsWith('.*')) return eventType.startsWith(pattern.slice(0, -1));
  return pattern === eventType || eventType.startsWith(`${pattern}.`);
}

export function findRetryJob(manifest: RetryJobManifest, eventType: string): RetryJobDefinition | undefined {
  return manifest.jobs.find((job) => job.eventTypes.some((pattern) => matches(pattern, eventType)));
}

export type RetryDecision = 'retry' | 'dead_letter' | 'unmatched';

export interface RetryPlan {
  decision: RetryDecision;
  jobId?: string;
  eventType: string;
  attemptsMade: number;
  maxAttempts?: number;
  delayMs?: number;
  nextAttemptAtMs?: number;
}

export type RetryEventName = 'events.retry.scheduled' | 'events.retry.dead_lettered' | 'events.retry.unmatched';

export interface RetryEvents {
  emit(event: { name: RetryEventName; eventType: string; jobId?: string; attemptsMade?: number; delayMs?: number }): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createRetryEvents(
  write: (line: string) => void = (line) => console.info(line),
): RetryEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      counters.set(event.name, (counters.get(event.name) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'event-retry', event: name, ...fields }));
      } catch {
        // Observability must never break retry planning.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

export interface PlanRetryInput {
  manifest: RetryJobManifest | unknown;
  eventType: string;
  /** Failures already recorded for this event. */
  attemptsMade: number;
  nowMs: number;
  /** Jitter value in [0, 1); defaults to 0.5. */
  random?: number;
  events?: RetryEvents;
}

/** Decide whether to retry or dead letter an event according to the manifest. */
export function planRetry(input: PlanRetryInput): RetryPlan {
  const manifest = parseRetryJobManifest(input.manifest);
  if (typeof input.eventType !== 'string' || input.eventType.length === 0) {
    throw new BackoffManifestError('eventType is required');
  }
  if (!Number.isSafeInteger(input.attemptsMade) || input.attemptsMade < 0) {
    throw new BackoffManifestError('attemptsMade must be a non-negative integer');
  }
  if (!Number.isFinite(input.nowMs) || input.nowMs < 0) {
    throw new BackoffManifestError('nowMs must be a non-negative timestamp');
  }
  const events = input.events ?? createRetryEvents();
  const job = findRetryJob(manifest, input.eventType);

  if (!job) {
    events.emit({ name: 'events.retry.unmatched', eventType: input.eventType });
    return { decision: 'unmatched', eventType: input.eventType, attemptsMade: input.attemptsMade };
  }
  if (!shouldRetry(job.policy, input.attemptsMade)) {
    events.emit({
      name: 'events.retry.dead_lettered',
      eventType: input.eventType,
      jobId: job.id,
      attemptsMade: input.attemptsMade,
    });
    return {
      decision: 'dead_letter',
      jobId: job.id,
      eventType: input.eventType,
      attemptsMade: input.attemptsMade,
      maxAttempts: job.policy.maxAttempts,
    };
  }
  const delayMs = computeBackoffDelayMs(job.policy, input.attemptsMade, input.random);
  events.emit({
    name: 'events.retry.scheduled',
    eventType: input.eventType,
    jobId: job.id,
    attemptsMade: input.attemptsMade,
    delayMs,
  });
  return {
    decision: 'retry',
    jobId: job.id,
    eventType: input.eventType,
    attemptsMade: input.attemptsMade,
    maxAttempts: job.policy.maxAttempts,
    delayMs,
    nextAttemptAtMs: Math.floor(input.nowMs) + delayMs,
  };
}
