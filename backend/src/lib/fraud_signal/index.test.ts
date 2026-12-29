import { describe, expect, it } from 'vitest';
import {
  FraudSignalBatchInputError,
  FraudSignalBatchProcessor,
  MAX_FRAUD_SIGNAL_BATCH_SIZE,
  evaluateFraudSignalBatch,
  extractRetryableFraudSignals,
  type FraudSignalBatchLogEntry,
  type FraudSignalBatchMetric,
  type FraudSignalBatchTraceSpan,
} from './index';

const VALID_RISK_SIGNAL = {
  id: 'sig_001',
  transactionId: 'tx_1001',
  category: 'velocity',
  severity: 'high',
  confidence: 0.875,
  observedAt: '2026-12-29T07:00:00.000Z',
};

const VALID_RECEIPT_SIGNAL = {
  signalId: 'sig_002',
  transactionId: 'tx_1002',
  category: 'device',
  severity: 'low',
  confidenceBps: 4200,
  observedAt: 1798527600,
};

describe('evaluateFraudSignalBatch (#1718 partial-failure semantics)', () => {
  it('evaluates a clean mixed-shape batch with full success status', async () => {
    const result = await evaluateFraudSignalBatch([VALID_RISK_SIGNAL, VALID_RECEIPT_SIGNAL], {
      traceId: 'trace-happy-1',
    });

    expect(result.traceId).toBe('trace-happy-1');
    expect(result.status).toBe('succeeded');
    expect(result.succeeded).toHaveLength(2);
    expect(result.failed).toHaveLength(0);
    expect(result.summary.total).toBe(2);
    expect(result.summary.succeededCount).toBe(2);
    expect(result.summary.failedCount).toBe(0);
    expect(result.summary.highestAction).toBe('review');
    expect(result.summary.actionCounts).toEqual({ monitor: 1, review: 1, block: 0 });
    expect(result.succeeded[0].signal.confidenceBps).toBe(8750);
    expect(result.succeeded[1].signal.id).toBe('sig_002');
  });

  it('isolates invalid payloads and returns partial_failure without aborting valid signals', async () => {
    const invalidSignal = {
      id: 'sig_bad',
      transactionId: 'tx_bad',
      category: 'unknown_cat',
      severity: 'critical',
      confidence: 1.5,
      observedAt: 'not-a-date',
    };

    const result = await evaluateFraudSignalBatch([
      VALID_RISK_SIGNAL,
      invalidSignal,
      VALID_RECEIPT_SIGNAL,
    ]);

    expect(result.status).toBe('partial_failure');
    expect(result.succeeded).toHaveLength(2);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toMatchObject({
      index: 1,
      status: 'failed',
      reason: 'validation_failed',
      retryable: false,
    });
    expect(result.failed[0].issues?.length).toBeGreaterThanOrEqual(3);
    expect(result.summary.nonRetryableFailedCount).toBe(1);
    expect(result.summary.retryableFailedCount).toBe(0);
  });

  it('marks duplicate signal IDs as non-retryable failures while keeping the first occurrence', async () => {
    const duplicate = { ...VALID_RISK_SIGNAL, transactionId: 'tx_dup' };
    const result = await evaluateFraudSignalBatch([VALID_RISK_SIGNAL, duplicate]);

    expect(result.status).toBe('partial_failure');
    expect(result.succeeded).toHaveLength(1);
    expect(result.succeeded[0].index).toBe(0);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toMatchObject({
      index: 1,
      reason: 'duplicate_signal_id',
      retryable: false,
      signalId: 'sig_001',
    });
  });

  it('isolates evaluator throws and timeouts as retryable failures and extracts retry candidates', async () => {
    const thirdSignal = {
      ...VALID_RISK_SIGNAL,
      id: 'sig_003',
      transactionId: 'tx_1003',
      severity: 'medium',
    };
    const rawSignals = [VALID_RISK_SIGNAL, VALID_RECEIPT_SIGNAL, thirdSignal, { bad: true }];

    const result = await evaluateFraudSignalBatch(rawSignals, {
      itemTimeoutMs: 30,
      concurrency: 2,
      evaluator: async (signal) => {
        if (signal.id === 'sig_002') {
          throw new Error('Upstream risk scorer 503');
        }
        if (signal.id === 'sig_003') {
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        return { providerScoreBps: 9100, overrideAction: 'block' };
      },
    });

    expect(result.status).toBe('partial_failure');
    expect(result.succeeded).toHaveLength(1);
    expect(result.succeeded[0]).toMatchObject({
      index: 0,
      effectiveAction: 'block',
      escalated: true,
      providerScoreBps: 9100,
    });

    expect(result.failed).toHaveLength(3);
    expect(result.summary.failureCountsByReason).toEqual({
      validation_failed: 1,
      duplicate_signal_id: 0,
      evaluator_error: 1,
      evaluator_timeout: 1,
    });
    expect(result.summary.retryableFailedCount).toBe(2);
    expect(result.summary.nonRetryableFailedCount).toBe(1);

    const retryable = extractRetryableFraudSignals(result, rawSignals);
    expect(retryable.map((r) => r.index)).toEqual([1, 2]);
    expect(retryable.map((r) => r.reason)).toEqual(['evaluator_error', 'evaluator_timeout']);
  });

  it('returns failed status with null highestAction when every item fails', async () => {
    const result = await evaluateFraudSignalBatch([null, { id: '' }]);

    expect(result.status).toBe('failed');
    expect(result.succeeded).toHaveLength(0);
    expect(result.failed).toHaveLength(2);
    expect(result.summary.highestAction).toBeNull();
  });

  it('fails closed on invalid batch payloads and invalid options', async () => {
    await expect(evaluateFraudSignalBatch([] as unknown[])).rejects.toThrow(
      FraudSignalBatchInputError,
    );
    await expect(evaluateFraudSignalBatch('not-array' as unknown as unknown[])).rejects.toThrow(
      FraudSignalBatchInputError,
    );
    const oversized = Array.from({ length: MAX_FRAUD_SIGNAL_BATCH_SIZE + 1 }, () => VALID_RISK_SIGNAL);
    await expect(evaluateFraudSignalBatch(oversized)).rejects.toThrow(FraudSignalBatchInputError);
    await expect(
      evaluateFraudSignalBatch([VALID_RISK_SIGNAL], { concurrency: 0 }),
    ).rejects.toThrow(FraudSignalBatchInputError);
    await expect(
      evaluateFraudSignalBatch([VALID_RISK_SIGNAL], { itemTimeoutMs: -5 }),
    ).rejects.toThrow(FraudSignalBatchInputError);
  });

  it('wires structured logs, metrics, and traces and survives throwing observers', async () => {
    const logs: FraudSignalBatchLogEntry[] = [];
    const metrics: FraudSignalBatchMetric[] = [];
    const traces: FraudSignalBatchTraceSpan[] = [];

    const processor = new FraudSignalBatchProcessor({
      telemetry: {
        onLog: (entry) => logs.push(entry),
        onMetric: (metric) => metrics.push(metric),
        onTrace: (span) => traces.push(span),
      },
    });

    const result = await processor.evaluateBatch([VALID_RISK_SIGNAL, { broken: true }], {
      traceId: 'trace-obs-1',
    });

    expect(result.status).toBe('partial_failure');
    expect(logs.map((l) => l.event)).toEqual([
      'fraud_signal.batch.started',
      'fraud_signal.item.failed',
      'fraud_signal.batch.completed',
    ]);
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      name: 'fraud_signal.evaluate_batch',
      traceId: 'trace-obs-1',
      status: 'partial_failure',
    });
    expect(metrics.some((m) => m.name === 'fraud_signal_batch_total')).toBe(true);
    expect(processor.getMetrics()).toEqual({
      batchesProcessed: 1,
      batchesSucceeded: 0,
      batchesPartialFailure: 1,
      batchesFailed: 0,
      itemsSucceeded: 1,
      itemsFailed: 1,
    });

    // Throwing telemetry hooks must never fail batch evaluation.
    const resilient = await evaluateFraudSignalBatch([VALID_RISK_SIGNAL], {
      telemetry: {
        onLog: () => {
          throw new Error('log sink down');
        },
        onMetric: () => {
          throw new Error('metric sink down');
        },
        onTrace: () => {
          throw new Error('trace sink down');
        },
      },
    });
    expect(resilient.status).toBe('succeeded');
  });
});
