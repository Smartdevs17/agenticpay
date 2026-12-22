import { describe, expect, it } from 'vitest';
import { createDeterministicBackoffReplayController } from './backoff_policy';

describe('developer-portal backoff_policy replay controller (#1727)', () => {
  it('previews schedules and verifies deterministic replays with identical digests', () => {
    const controller = createDeterministicBackoffReplayController(
      {
        id: 'portal-webhook-retry',
        strategy: 'exponential',
        baseDelayMs: 250,
        maxDelayMs: 5_000,
        maxAttempts: 4,
        jitterRatio: 0.2,
      },
      () => 1_700_000_000_000
    );

    const startAt = Date.UTC(2026, 11, 22, 9, 30, 0);
    const preview = controller.previewSchedule('delivery-99', startAt);
    expect(preview).toHaveLength(4);

    const reportA = controller.verifyReplay('delivery-99', startAt, [
      { attempt: 1, succeeded: false, errorCode: 'TIMEOUT', observedDelayMs: preview[0].delayMs },
      { attempt: 2, succeeded: true },
    ]);
    const reportB = controller.verifyReplay('delivery-99', startAt, [
      { attempt: 1, succeeded: false, errorCode: 'TIMEOUT', observedDelayMs: preview[0].delayMs },
      { attempt: 2, succeeded: true },
    ]);

    expect(reportA.trace.deterministic).toBe(true);
    expect(reportA.trace.digest).toBe(reportB.trace.digest);
    expect(reportA.metrics.replaysVerified).toBe(1);
    expect(reportB.metrics.replaysVerified).toBe(2);
    expect(reportA.events.length).toBeGreaterThan(0);
  });
});
