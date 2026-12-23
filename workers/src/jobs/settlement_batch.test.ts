import { describe, expect, it, vi } from 'vitest';
import { runSettlementBatchJob, type SettlementBatchTelemetry } from './settlement_batch';

describe('workers/src/jobs/settlement_batch (#1715)', () => {
  it('completes valid items with partial_success semantics and tags retryable rail failures', async () => {
    const telemetry: SettlementBatchTelemetry[] = [];
    const summary = await runSettlementBatchJob(
      {
        batchId: 'sb-1',
        tenantId: 't-1',
        maxFailureRatio: 0.6,
        items: [
          { itemId: 's-1', tenantId: 't-1', destination: 'G-1', currency: 'USDC', amountMinor: 10_000 },
          { itemId: 's-2', tenantId: 't-1', destination: 'G-2', currency: 'USDC', amountMinor: 20_000 },
          { itemId: 's-3', tenantId: 't-1', destination: 'G-3', currency: 'USDC', amountMinor: 30_000 },
          { itemId: 's-bad', tenantId: 't-1', destination: 'G-4', currency: 'USDC', amountMinor: 0 },
        ],
      },
      {
        settleItem: vi.fn(async (item) => {
          if (item.itemId === 's-2') throw new Error('503 temporary rail congestion');
          return { txHash: `hash-${item.itemId}` };
        }),
      },
      { onTelemetry: (e) => telemetry.push(e) },
    );

    expect(summary.status).toBe('partial_success');
    expect(summary.settledItems).toHaveLength(2);
    expect(summary.settledTotalMinor).toBe(40_000);
    expect(summary.failedItems).toHaveLength(2);
    expect(summary.failedItems.find((f) => f.itemId === 's-2')?.retryable).toBe(true);
    expect(summary.failedItems.find((f) => f.itemId === 's-bad')?.retryable).toBe(false);
    expect(telemetry[0].type).toBe('settlement_batch.partial');
  });

  it('halts remaining items when execution failure ratio breaches circuit threshold', async () => {
    const summary = await runSettlementBatchJob(
      {
        batchId: 'sb-circuit',
        tenantId: 't-1',
        maxFailureRatio: 0.4,
        items: [
          { itemId: 'c-1', tenantId: 't-1', destination: 'G-1', currency: 'USD', amountMinor: 1000 },
          { itemId: 'c-2', tenantId: 't-1', destination: 'G-2', currency: 'USD', amountMinor: 1000 },
          { itemId: 'c-3', tenantId: 't-1', destination: 'G-3', currency: 'USD', amountMinor: 1000 },
        ],
      },
      {
        settleItem: vi.fn().mockRejectedValue(new Error('rail timeout')),
      },
      { minSamplesForCircuit: 2 },
    );

    expect(summary.status).toBe('halted_by_circuit');
    expect(summary.failedItems).toHaveLength(2);
    expect(summary.skippedItems).toEqual(['c-3']);
  });
});
