import { describe, expect, it, vi } from 'vitest';
import {
  FraudSignalEvaluator,
  type FraudSignalProvider,
  type FraudTelemetryEvent,
} from './index';

const BASE_TX = {
  transactionId: 'tx-fraud-1',
  tenantId: 'tenant-1',
  actorId: 'acct-9',
  amountMinor: 120_000,
  currency: 'USD',
};

describe('FraudSignalEvaluator partial-failure semantics (#1718)', () => {
  it('computes weighted score in full mode when all providers succeed', async () => {
    const events: FraudTelemetryEvent[] = [];
    const p1: FraudSignalProvider = {
      id: 'velocity',
      weight: 2,
      evaluate: vi.fn(async () => ({ score: 20, flags: ['normal_velocity'] })),
    };
    const p2: FraudSignalProvider = {
      id: 'device',
      weight: 1,
      evaluate: vi.fn(async () => ({ score: 35, flags: ['known_device'] })),
    };

    const evaluator = new FraudSignalEvaluator({
      providers: [p1, p2],
      onTelemetry: (e) => events.push(e),
    });

    const report = await evaluator.evaluate(BASE_TX);
    expect(report.mode).toBe('full');
    expect(report.decision).toBe('allow');
    expect(report.compositeScore).toBe(25);
    expect(report.succeededCount).toBe(2);
    expect(events[0].type).toBe('fraud_signal.evaluated');
  });

  it('degrades gracefully on partial non-critical failure while applying risk penalty', async () => {
    const events: FraudTelemetryEvent[] = [];
    const p1: FraudSignalProvider = {
      id: 'velocity',
      weight: 1,
      evaluate: vi.fn(async () => ({ score: 35, flags: ['spike'] })),
    };
    const p2: FraudSignalProvider = {
      id: 'device',
      weight: 1,
      evaluate: vi.fn(async () => ({ score: 35, flags: [] })),
    };
    const p3: FraudSignalProvider = {
      id: 'geo-ip',
      weight: 1,
      evaluate: vi.fn().mockRejectedValue(new Error('upstream 503')),
    };

    const evaluator = new FraudSignalEvaluator({
      providers: [p1, p2, p3],
      minQuorum: 2,
      partialFailurePenalty: 15,
      onTelemetry: (e) => events.push(e),
    });

    const report = await evaluator.evaluate(BASE_TX);
    expect(report.mode).toBe('degraded_partial');
    expect(report.compositeScore).toBe(50);
    expect(report.decision).toBe('review');
    expect(report.flags).toContain('partial_provider_failure');
    expect(events[0].type).toBe('fraud_signal.degraded');
    expect(events[0].failedProviders).toEqual(['geo-ip']);
  });

  it('fails closed when a critical provider fails or quorum is not met', async () => {
    const criticalDown: FraudSignalProvider = {
      id: 'sanctions-core',
      weight: 2,
      critical: true,
      evaluate: vi.fn().mockRejectedValue(new Error('network error')),
    };
    const okProvider: FraudSignalProvider = {
      id: 'device',
      weight: 1,
      evaluate: vi.fn(async () => ({ score: 5, flags: [] })),
    };

    const evaluator = new FraudSignalEvaluator({
      providers: [criticalDown, okProvider],
      minQuorum: 1,
    });

    const report = await evaluator.evaluate(BASE_TX);
    expect(report.mode).toBe('fail_closed');
    expect(report.decision).toBe('block');
    expect(report.flags).toContain('critical_provider_unavailable');

    const slowProvider: FraudSignalProvider = {
      id: 'slow',
      weight: 1,
      timeoutMs: 15,
      evaluate: () => new Promise((resolve) => setTimeout(() => resolve({ score: 10, flags: [] }), 120)),
    };
    const noQuorum = new FraudSignalEvaluator({ providers: [slowProvider], minQuorum: 1 });
    const timedOut = await noQuorum.evaluate(BASE_TX);
    expect(timedOut.mode).toBe('fail_closed');
    expect(timedOut.providers[0].status).toBe('timeout');
    expect(timedOut.flags).toContain('quorum_not_met');
  });
});
