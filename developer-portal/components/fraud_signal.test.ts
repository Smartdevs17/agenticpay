import { describe, expect, it } from 'vitest';
import { createPortalFraudSignalBatchController } from './fraud_signal';

const SIGNAL_A = {
  id: 'sig_portal_1',
  transactionId: 'tx_portal_1',
  category: 'velocity',
  severity: 'medium',
  confidence: 0.72,
  observedAt: '2026-12-29T07:05:00.000Z',
};

const SIGNAL_B = {
  signalId: 'sig_portal_2',
  transactionId: 'tx_portal_2',
  category: 'location',
  severity: 'high',
  confidenceBps: 9350,
  observedAt: 1798527900,
};

describe('Developer Portal fraud_signal controller (#1718)', () => {
  it('renders success view model and records observability telemetry', async () => {
    const controller = createPortalFraudSignalBatchController();
    const view = await controller.evaluateBatch([SIGNAL_A, SIGNAL_B], {
      traceId: 'portal-trace-1',
    });

    expect(view.batchStatus).toBe('succeeded');
    expect(view.banner.tone).toBe('success');
    expect(view.canRetryFailed).toBe(false);
    expect(view.succeededRows).toHaveLength(2);
    expect(view.succeededRows[1].confidencePct).toBe(93.5);
    expect(view.failedRows).toHaveLength(0);

    const telemetry = controller.getTelemetry();
    expect(telemetry.traces).toHaveLength(1);
    expect(telemetry.logs.length).toBeGreaterThanOrEqual(2);
    expect(controller.getMetrics().batchesSucceeded).toBe(1);
  });

  it('surfaces partial_failure and selectively retries only transient failures', async () => {
    let attemptsForB = 0;
    let attemptsForA = 0;

    const controller = createPortalFraudSignalBatchController({
      evaluator: async (signal) => {
        if (signal.id === 'sig_portal_1') {
          attemptsForA += 1;
          return;
        }
        attemptsForB += 1;
        if (attemptsForB === 1) {
          throw new Error('Transient scorer outage');
        }
        return { providerScoreBps: 9800, overrideAction: 'block' };
      },
    });

    const rawSignals = [SIGNAL_A, SIGNAL_B];
    const firstView = await controller.evaluateBatch(rawSignals);

    expect(firstView.batchStatus).toBe('partial_failure');
    expect(firstView.banner.tone).toBe('warning');
    expect(firstView.canRetryFailed).toBe(true);
    expect(firstView.succeededRows).toHaveLength(1);
    expect(firstView.failedRows).toHaveLength(1);
    expect(firstView.failedRows[0]).toMatchObject({
      index: 1,
      reason: 'evaluator_error',
      retryable: true,
    });

    const retriedView = await controller.retryFailed(firstView, rawSignals);

    expect(retriedView.batchStatus).toBe('succeeded');
    expect(retriedView.banner.tone).toBe('success');
    expect(retriedView.canRetryFailed).toBe(false);
    expect(retriedView.succeededRows).toHaveLength(2);
    expect(retriedView.succeededRows[1]).toMatchObject({
      id: 'sig_portal_2',
      effectiveAction: 'block',
      escalated: true,
      providerScoreBps: 9800,
    });
    // Already-succeeded item A was not re-evaluated during selective retry.
    expect(attemptsForA).toBe(1);
    expect(attemptsForB).toBe(2);
  });

  it('renders danger banner and disables retry when all items fail validation', async () => {
    const controller = createPortalFraudSignalBatchController();
    const view = await controller.evaluateBatch([{ invalid: true }, null]);

    expect(view.batchStatus).toBe('failed');
    expect(view.banner.tone).toBe('danger');
    expect(view.canRetryFailed).toBe(false);
    expect(view.failedRows).toHaveLength(2);

    // Calling retryFailed when nothing is retryable is a safe no-op.
    const same = await controller.retryFailed(view, [{ invalid: true }, null]);
    expect(same).toBe(view);
  });
});
