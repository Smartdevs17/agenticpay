import { describe, expect, it } from 'vitest';
import {
  BackoffManifestError,
  createRetryEvents,
  parseRetryJobManifest,
  planRetry,
  type RetryJobManifest,
} from './backoff_policy.js';

const manifest: RetryJobManifest = {
  version: 1,
  jobs: [
    {
      id: 'webhooks',
      eventTypes: ['webhook.*', 'payment.failed'],
      policy: { baseDelayMs: 1000, multiplier: 2, maxDelayMs: 4000, jitter: 'none', maxAttempts: 3 },
    },
    {
      id: 'payments',
      eventTypes: ['payment.*'],
      policy: { baseDelayMs: 500, multiplier: 2, maxDelayMs: 2000, jitter: 'equal', maxAttempts: 2 },
    },
  ],
};

describe('event retry job manifest', () => {
  it('validates a manifest and rejects unknown or duplicate jobs', () => {
    expect(parseRetryJobManifest(manifest)).toEqual(manifest);
    expect(() => parseRetryJobManifest({ version: 2, jobs: manifest.jobs })).toThrow(BackoffManifestError);
    expect(() => parseRetryJobManifest({ version: 1, jobs: [] })).toThrow(/1-64/);
    expect(() => parseRetryJobManifest({ version: 1, jobs: [manifest.jobs[0], manifest.jobs[0]] })).toThrow(/duplicated/);
    expect(() => parseRetryJobManifest({
      version: 1,
      jobs: [{ id: 'bad', eventTypes: ['bad pattern!'], policy: manifest.jobs[0].policy }],
    })).toThrow(/pattern/);
    expect(() => parseRetryJobManifest({
      version: 1,
      jobs: [{ id: 'bad', eventTypes: ['payment.*'], policy: { ...manifest.jobs[0].policy, baseDelayMs: 0 } }],
    })).toThrow();
  });

  it('schedules retries with backoff and dead letters when attempts are spent', () => {
    const lines: string[] = [];
    const events = createRetryEvents((line) => lines.push(line));

    const first = planRetry({ manifest, eventType: 'webhook.delivery', attemptsMade: 0, nowMs: 10_000, events });
    expect(first).toMatchObject({ decision: 'retry', jobId: 'webhooks', delayMs: 1000, nextAttemptAtMs: 11_000 });

    const second = planRetry({ manifest, eventType: 'webhook.delivery', attemptsMade: 1, nowMs: 20_000, events });
    expect(second).toMatchObject({ decision: 'retry', delayMs: 2000, nextAttemptAtMs: 22_000 });

    const dead = planRetry({ manifest, eventType: 'webhook.delivery', attemptsMade: 3, nowMs: 30_000, events });
    expect(dead).toMatchObject({ decision: 'dead_letter', jobId: 'webhooks', maxAttempts: 3 });

    expect(events.snapshot()).toEqual({
      'events.retry.scheduled': 2,
      'events.retry.dead_lettered': 1,
    });
    expect(JSON.parse(lines[0])).toMatchObject({ event: 'events.retry.scheduled', eventType: 'webhook.delivery' });
  });

  it('picks the first matching job and reports unmatched events', () => {
    const events = createRetryEvents(() => {});
    const matched = planRetry({ manifest, eventType: 'payment.failed', attemptsMade: 0, nowMs: 0, events });
    expect(matched.jobId).toBe('webhooks');
    const payments = planRetry({ manifest, eventType: 'payment.created', attemptsMade: 0, nowMs: 0, random: 0, events });
    expect(payments).toMatchObject({ decision: 'retry', jobId: 'payments', delayMs: 250 });

    const unmatched = planRetry({ manifest, eventType: 'dispute.opened', attemptsMade: 0, nowMs: 0, events });
    expect(unmatched).toEqual({ decision: 'unmatched', eventType: 'dispute.opened', attemptsMade: 0 });
    expect(events.snapshot()['events.retry.unmatched']).toBe(1);
  });
});
