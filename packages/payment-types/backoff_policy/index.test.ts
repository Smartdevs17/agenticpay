import { describe, expect, it } from 'vitest';
import {
  DeterministicBackoffEngine,
  deriveDeterministicUnit,
  validateBackoffPolicy,
  type BackoffPolicyConfig,
  type BackoffTelemetryEvent,
} from './index';

const BASE_POLICY: BackoffPolicyConfig = {
  id: 'payment-webhook-exp',
  strategy: 'exponential',
  baseDelayMs: 500,
  maxDelayMs: 10_000,
  maxAttempts: 5,
  jitterRatio: 0.25,
};

describe('DeterministicBackoffEngine (#1727)', () => {
  it('validates invalid policy configurations strictly', () => {
    expect(() => validateBackoffPolicy({ ...BASE_POLICY, id: '   ' })).toThrow(RangeError);
    expect(() => validateBackoffPolicy({ ...BASE_POLICY, baseDelayMs: 0 })).toThrow(RangeError);
    expect(() => validateBackoffPolicy({ ...BASE_POLICY, maxDelayMs: 100 })).toThrow(RangeError);
    expect(() => validateBackoffPolicy({ ...BASE_POLICY, maxAttempts: 0 })).toThrow(RangeError);
    expect(() => validateBackoffPolicy({ ...BASE_POLICY, jitterRatio: 1.5 })).toThrow(RangeError);
    expect(() => validateBackoffPolicy({ ...BASE_POLICY, budgetCapMs: -5 })).toThrow(RangeError);
  });

  it('produces bit-for-bit identical schedules across independent engine instances', () => {
    const engineA = new DeterministicBackoffEngine(BASE_POLICY);
    const engineB = new DeterministicBackoffEngine(BASE_POLICY);
    const startMs = Date.UTC(2026, 11, 22, 9, 0, 0);

    const planA = engineA.planSchedule('tx-replay-001', startMs);
    const planB = engineB.planSchedule('tx-replay-001', startMs);

    expect(planA).toEqual(planB);
    expect(planA).toHaveLength(5);
    for (const step of planA) {
      expect(step.delayMs).toBeGreaterThanOrEqual(1);
      expect(step.delayMs).toBeLessThanOrEqual(BASE_POLICY.maxDelayMs);
    }

    // Distinct replay keys derive distinct jitter units
    const u1 = deriveDeterministicUnit(BASE_POLICY.id, 'tx-replay-001', 1);
    const u2 = deriveDeterministicUnit(BASE_POLICY.id, 'tx-replay-002', 1);
    expect(u1).not.toEqual(u2);
  });

  it('supports fixed, linear, exponential, and decorrelated_jitter strategies', () => {
    const fixed = new DeterministicBackoffEngine({
      ...BASE_POLICY,
      strategy: 'fixed',
      jitterRatio: 0,
    });
    expect(fixed.planSchedule('k1', 0).map((s) => s.delayMs)).toEqual([500, 500, 500, 500, 500]);

    const linear = new DeterministicBackoffEngine({
      ...BASE_POLICY,
      strategy: 'linear',
      jitterRatio: 0,
    });
    expect(linear.planSchedule('k1', 0).map((s) => s.delayMs)).toEqual([500, 1000, 1500, 2000, 2500]);

    const decorrA = new DeterministicBackoffEngine({
      ...BASE_POLICY,
      strategy: 'decorrelated_jitter',
    });
    const decorrB = new DeterministicBackoffEngine({
      ...BASE_POLICY,
      strategy: 'decorrelated_jitter',
    });
    const seqA = decorrA.planSchedule('k-decorr', 1000);
    const seqB = decorrB.planSchedule('k-decorr', 1000);
    expect(seqA).toEqual(seqB);
    expect(seqA.every((s) => s.delayMs >= 500 && s.delayMs <= 10_000)).toBe(true);
  });

  it('enforces budgetCapMs and emits telemetry events and metrics', () => {
    const events: BackoffTelemetryEvent[] = [];
    const engine = new DeterministicBackoffEngine(
      {
        ...BASE_POLICY,
        jitterRatio: 0,
        budgetCapMs: 2_000,
      },
      { onEvent: (ev) => events.push(ev), clock: () => 1_700_000_000_000 }
    );

    // 500 + 1000 = 1500 <= 2000; attempt 3 (2000) would push to 3500 > 2000
    const plan = engine.planSchedule('tx-budget', 0);
    expect(plan.map((p) => p.delayMs)).toEqual([500, 1000]);
    expect(engine.getMetrics().budgetExhaustions).toBe(1);
    expect(events.some((e) => e.type === 'budget_exhausted')).toBe(true);
  });

  it('verifies deterministic replay traces and flags non-deterministic drift', () => {
    const engine = new DeterministicBackoffEngine(BASE_POLICY);
    const startMs = Date.UTC(2026, 11, 22, 10, 0, 0);
    const expected = engine.planSchedule('order-42', startMs);

    const exact = engine.replay('order-42', startMs, [
      { attempt: 1, succeeded: false, errorCode: 'UPSTREAM_503', observedDelayMs: expected[0].delayMs },
      { attempt: 2, succeeded: false, errorCode: 'TIMEOUT', observedDelayMs: expected[1].delayMs },
      { attempt: 3, succeeded: true },
    ]);
    expect(exact.deterministic).toBe(true);
    expect(exact.succeeded).toBe(true);
    expect(exact.exhausted).toBe(false);
    expect(exact.mismatches).toEqual([]);
    expect(exact.digest).toMatch(/^[a-f0-9]{64}$/);

    const drifted = engine.replay('order-42', startMs, [
      { attempt: 1, succeeded: false, errorCode: 'UPSTREAM_503', observedDelayMs: expected[0].delayMs + 77 },
      { attempt: 2, succeeded: true },
    ]);
    expect(drifted.deterministic).toBe(false);
    expect(drifted.mismatches).toHaveLength(1);
    expect(drifted.mismatches[0]).toMatchObject({
      attempt: 1,
      field: 'delayMs',
      expected: expected[0].delayMs,
      observed: expected[0].delayMs + 77,
    });
  });

  it('halts immediately on non-retryable error codes', () => {
    const engine = new DeterministicBackoffEngine(BASE_POLICY);
    const trace = engine.replay('order-auth-fail', 0, [
      { attempt: 1, succeeded: false, errorCode: 'POLICY_DENIED' },
      { attempt: 2, succeeded: true },
    ]);
    expect(trace.exhausted).toBe(true);
    expect(trace.succeeded).toBe(false);
    expect(trace.steps).toHaveLength(1);
    expect(trace.steps[0].decision).toBe('halt_non_retryable');
    expect(engine.getMetrics().nonRetryableHalts).toBe(1);
  });
});
