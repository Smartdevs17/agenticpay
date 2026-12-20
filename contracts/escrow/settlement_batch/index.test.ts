import { describe, expect, it } from 'vitest';
import {
  SettlementBatchCoordinator,
  createSettlementBatchEvents,
  type SettlementBatchItem,
} from './index.js';

const ITEMS: SettlementBatchItem[] = [
  { itemId: 'itm_1', escrowId: 'esc_1', beneficiaryId: 'ben_1', amountMinor: 1000 },
  { itemId: 'itm_2', escrowId: 'esc_2', beneficiaryId: 'ben_2', amountMinor: 2000 },
  { itemId: 'itm_3', escrowId: 'esc_3', beneficiaryId: 'ben_3', amountMinor: 3000 },
];

describe('SettlementBatchCoordinator with resumable progress (#1738)', () => {
  it('creates, resumes, commits chunks in order with idempotent replay, and finalizes', async () => {
    const now = 1_700_000_000;
    const events = createSettlementBatchEvents(() => {});
    const coord = new SettlementBatchCoordinator({ nowSeconds: () => now, events });

    const created = await coord.createBatch({
      batchId: 'bat_1',
      tenantId: 'ten_1',
      currency: 'USDC',
      items: ITEMS,
    });
    expect(created.resumed).toBe(false);
    expect(created.checkpoint).toMatchObject({
      totalItems: 3,
      settledItems: 0,
      nextSequence: 1,
      percentComplete: 0,
    });

    // Re-creating with identical manifest resumes cleanly
    const resumed = await coord.createBatch({
      batchId: 'bat_1',
      tenantId: 'ten_1',
      currency: 'USDC',
      items: ITEMS,
    });
    expect(resumed.resumed).toBe(true);

    // Out-of-order chunk 2 before chunk 1 fails with expectedSequence
    await expect(
      coord.commitChunk({
        batchId: 'bat_1',
        sequence: 2,
        itemIds: ['itm_3'],
        railReferences: { itm_3: 'tx_3' },
      }),
    ).rejects.toMatchObject({ code: 'OUT_OF_ORDER', details: { expectedSequence: 1 } });

    // Commit chunk 1
    const c1 = await coord.commitChunk({
      batchId: 'bat_1',
      sequence: 1,
      itemIds: ['itm_1', 'itm_2'],
      railReferences: { itm_1: 'tx_1', itm_2: 'tx_2' },
    });
    expect(c1.duplicate).toBe(false);
    expect(c1.checkpoint).toMatchObject({
      settledItems: 2,
      remainingItemIds: ['itm_3'],
      nextSequence: 2,
      percentComplete: 66,
    });

    // Replaying identical chunk 1 is idempotent
    const c1Dup = await coord.commitChunk({
      batchId: 'bat_1',
      sequence: 1,
      itemIds: ['itm_1', 'itm_2'],
      railReferences: { itm_1: 'tx_1', itm_2: 'tx_2' },
    });
    expect(c1Dup.duplicate).toBe(true);

    // Finalizing while incomplete fails with remainingItemIds
    await expect(coord.finalize('bat_1')).rejects.toMatchObject({
      code: 'BATCH_INCOMPLETE',
      details: { remainingItemIds: ['itm_3'] },
    });

    // Commit chunk 2 and finalize
    await coord.commitChunk({
      batchId: 'bat_1',
      sequence: 2,
      itemIds: ['itm_3'],
      railReferences: { itm_3: 'tx_3' },
    });
    const fin = await coord.finalize('bat_1');
    expect(fin.checkpoint.status).toBe('settled');
    expect(fin.checkpoint.percentComplete).toBe(100);
    expect(events.snapshot()['settlement_batch.settled']).toBe(1);
  });

  it('rejects manifest conflicts, chunk conflicts, duplicate items, and expired windows', async () => {
    let now = 1_700_000_000;
    const coord = new SettlementBatchCoordinator({ nowSeconds: () => now });

    await coord.createBatch({
      batchId: 'bat_exp',
      tenantId: 'ten_1',
      currency: 'USD',
      items: ITEMS,
      resumableUntil: now + 60,
    });

    await expect(
      coord.createBatch({
        batchId: 'bat_exp',
        tenantId: 'ten_1',
        currency: 'EUR',
        items: ITEMS,
      }),
    ).rejects.toMatchObject({ code: 'BATCH_CONFLICT', status: 409 });

    await coord.commitChunk({
      batchId: 'bat_exp',
      sequence: 1,
      itemIds: ['itm_1'],
      railReferences: { itm_1: 'tx_1' },
    });

    await expect(
      coord.commitChunk({
        batchId: 'bat_exp',
        sequence: 1,
        itemIds: ['itm_1'],
        railReferences: { itm_1: 'tx_different' },
      }),
    ).rejects.toMatchObject({ code: 'CHUNK_CONFLICT', status: 409 });

    await expect(
      coord.commitChunk({
        batchId: 'bat_exp',
        sequence: 2,
        itemIds: ['itm_1'],
        railReferences: { itm_1: 'tx_1' },
      }),
    ).rejects.toMatchObject({ code: 'DUPLICATE_ITEM', status: 409 });

    now += 120;
    await expect(
      coord.commitChunk({
        batchId: 'bat_exp',
        sequence: 2,
        itemIds: ['itm_2'],
        railReferences: { itm_2: 'tx_2' },
      }),
    ).rejects.toMatchObject({ code: 'BATCH_EXPIRED', status: 410 });
  });
});
