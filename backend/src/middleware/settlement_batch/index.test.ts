import { describe, expect, it } from 'vitest';
import { partitionSettlementBatch } from './index';

describe('backend/src/middleware/settlement_batch (#1715)', () => {
  it('partitions valid items from duplicate, cross-tenant, and invalid items without aborting the batch', () => {
    const part = partitionSettlementBatch({
      batchId: 'batch-1',
      tenantId: 'tenant-1',
      items: [
        { itemId: 'i-1', tenantId: 'tenant-1', destination: 'acct-a', currency: 'usdc', amountMinor: 10_000 },
        { itemId: 'i-1', tenantId: 'tenant-1', destination: 'acct-a', currency: 'USDC', amountMinor: 10_000 },
        { itemId: 'i-2', tenantId: 'tenant-other', destination: 'acct-b', currency: 'USDC', amountMinor: 5_000 },
        { itemId: 'i-3', tenantId: 'tenant-1', destination: 'acct-c', currency: 'USD', amountMinor: -50 },
        { itemId: 'i-4', tenantId: 'tenant-1', destination: 'acct-d', currency: 'EUR', amountMinor: 20_000 },
      ],
    });

    expect(part.accepted).toHaveLength(2);
    expect(part.accepted[0].currency).toBe('USDC');
    expect(part.rejected).toHaveLength(3);
    expect(part.rejected.map((r) => r.reason)).toEqual([
      'duplicate itemId in batch',
      'cross-tenant item rejected',
      'amountMinor must be a positive integer',
    ]);
  });

  it('rejects empty batches and invalid failure ratios', () => {
    expect(() =>
      partitionSettlementBatch({ batchId: 'b', tenantId: 't', items: [] }),
    ).toThrow(/at least one item/);
    expect(() =>
      partitionSettlementBatch({
        batchId: 'b',
        tenantId: 't',
        maxFailureRatio: 2,
        items: [{ itemId: 'i-1', tenantId: 't', destination: 'd', currency: 'USD', amountMinor: 100 }],
      }),
    ).toThrow(/maxFailureRatio/);
  });
});
