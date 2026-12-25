import { describe, expect, it } from 'vitest';
import {
  FRAUD_SIGNAL_FORMAT,
  FraudSignalBatchGate,
  computeLocalHeuristicScore,
  decideItemFraudSignal,
  evaluateBatchFraudSignals,
  type BatchPayoutFraudItem,
  type FraudSignalTelemetryEvent,
  type RemoteFraudSignalClient,
} from './fraud_signal';

const baseItem = (overrides: Partial<BatchPayoutFraudItem> = {}): BatchPayoutFraudItem => ({
  itemId: 'item-1',
  tenantId: 'tenant-acme',
  recipientId: 'rec-1',
  amountUsd: 500,
  velocity1h: 1,
  accountAgeDays: 180,
  newBeneficiary: false,
  countryRiskScore: 0.05,
  readings: [
    { providerId: 'ml_model', status: 'ok', weight: 2, score: 0.2 },
    { providerId: 'velocity', status: 'ok', weight: 1, score: 0.35 },
  ],
  ...overrides,
});

describe('batch payout fraud signal contract with graceful degradation', () => {
  it('approves healthy low-risk batch in full mode', () => {
    const events: FraudSignalTelemetryEvent[] = [];
    const result = evaluateBatchFraudSignals('batch-001', [baseItem()], {
      onEvent: (e) => events.push(e),
      correlationId: 'corr-1',
      traceId: 'trace-1',
    });

    expect(result.format).toBe(FRAUD_SIGNAL_FORMAT);
    expect(result.decision).toBe('approve');
    expect(result.mode).toBe('full');
    expect(result.degradedItemCount).toBe(0);
    expect(result.healthyProviderRatio).toBe(1);
    expect(result.items[0].riskScore).toBe(0.25);
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe('fraud_signal.batch_evaluated');
  });

  it('degrades partially when optional provider fails and escalates high-value payouts to review', () => {
    const readings = [
      { providerId: 'ml_model', status: 'ok' as const, weight: 3, score: 0.2 },
      { providerId: 'device_fp', status: 'timeout' as const, weight: 1, error: 'timeout' },
    ];

    const lowValue = decideItemFraudSignal(baseItem({ amountUsd: 1_000, readings }));
    expect(lowValue.mode).toBe('partial');
    expect(lowValue.confidence).toBe(0.75);
    expect(lowValue.decision).toBe('approve');

    const highValue = decideItemFraudSignal(baseItem({ itemId: 'item-hv', amountUsd: 12_000, readings }));
    expect(highValue.mode).toBe('partial');
    expect(highValue.decision).toBe('review');
    expect(highValue.warnings).toContain('degraded_high_value_payout:escalated_to_review');
  });

  it('falls back to deterministic local heuristic when all providers fail or return invalid scores', () => {
    const item = baseItem({
      amountUsd: 30_000,
      velocity1h: 12,
      accountAgeDays: 2,
      newBeneficiary: true,
      countryRiskScore: 0.9,
      readings: [
        { providerId: 'ml_model', status: 'ok', weight: 2, score: Number.NaN },
        { providerId: 'graph', status: 'error', weight: 1, error: '503' },
      ],
    });

    const result = decideItemFraudSignal(item);
    expect(result.mode).toBe('heuristic_fallback');
    expect(result.riskScore).toBe(computeLocalHeuristicScore(item));
    expect(result.decision).toBe('block');
    expect(result.warnings).toContain('provider:ml_model:invalid_score');
  });

  it('forces fail-safe review when a required provider is unavailable', () => {
    const result = decideItemFraudSignal(
      baseItem({
        amountUsd: 50,
        readings: [
          { providerId: 'sanctions', status: 'error', weight: 1, required: true, error: 'offline' },
          { providerId: 'ml_model', status: 'ok', weight: 3, score: 0.05 },
        ],
      }),
    );

    expect(result.mode).toBe('fail_safe_review');
    expect(result.decision).toBe('review');
    expect(result.warnings).toContain('required_provider_unavailable:fail_safe_review');
  });

  it('rejects invalid batch ids, duplicate items, and duplicate providers', () => {
    expect(() => evaluateBatchFraudSignals('bad batch!', [baseItem()])).toThrow(/invalid fraud signal batch/);
    expect(() => evaluateBatchFraudSignals('batch-dup', [baseItem(), baseItem()])).toThrow(/duplicate payout item/);
    expect(() =>
      decideItemFraudSignal(
        baseItem({
          readings: [
            { providerId: 'ml', status: 'ok', weight: 1, score: 0.1 },
            { providerId: 'ml', status: 'ok', weight: 1, score: 0.2 },
          ],
        }),
      ),
    ).toThrow(/duplicate provider/);
  });

  it('degrades gracefully on ML service outage, opens circuit breaker, and recovers after cooldown', async () => {
    let clockMs = 10_000;
    let shouldFail = true;
    let fetchCalls = 0;
    const events: FraudSignalTelemetryEvent[] = [];

    const client: RemoteFraudSignalClient = {
      async fetchReadings(_batchId, items) {
        fetchCalls += 1;
        if (shouldFail) throw new Error('ml-service 503');
        return Object.fromEntries(
          items.map((item) => [item.itemId, [{ providerId: 'ml_model', status: 'ok' as const, weight: 1, score: 0.15 }]]),
        );
      },
    };

    const gate = new FraudSignalBatchGate({
      client,
      circuitFailureThreshold: 2,
      circuitCooldownMs: 30_000,
      now: () => clockMs,
      onEvent: (e) => events.push(e),
    });

    const itemNoReadings = baseItem({ readings: undefined });

    // Failure 1 -> fallback
    const r1 = await gate.evaluateBatch('batch-g1', [itemNoReadings], { correlationId: 'c1' });
    expect(r1.mode).toBe('heuristic_fallback');
    expect(r1.decision).toBe('approve');
    expect(gate.isCircuitOpen).toBe(false);

    // Failure 2 -> trips circuit breaker open
    await gate.evaluateBatch('batch-g2', [itemNoReadings], { correlationId: 'c2' });
    expect(gate.isCircuitOpen).toBe(true);
    expect(fetchCalls).toBe(2);

    // While circuit is open, remote client is bypassed
    const r3 = await gate.evaluateBatch('batch-g3', [itemNoReadings], { correlationId: 'c3' });
    expect(fetchCalls).toBe(2);
    expect(r3.mode).toBe('heuristic_fallback');

    // After cooldown and recovery, circuit closes and full mode resumes
    clockMs += 31_000;
    shouldFail = false;
    const r4 = await gate.evaluateBatch('batch-g4', [itemNoReadings], { correlationId: 'c4' });
    expect(fetchCalls).toBe(3);
    expect(r4.mode).toBe('full');
    expect(gate.isCircuitOpen).toBe(false);
    expect(events.some((e) => e.event === 'fraud_signal.gate_circuit_opened')).toBe(true);
    expect(events.some((e) => e.event === 'fraud_signal.gate_circuit_closed')).toBe(true);
    expect(gate.getMetrics().circuitOpens).toBe(1);
    expect(gate.getMetrics().gateFallbacks).toBe(3);
  });
});
