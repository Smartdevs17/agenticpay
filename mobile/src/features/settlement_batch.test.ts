import { describe, expect, it } from 'vitest';
import { SettlementBatchCoordinator } from '../../../contracts/escrow/settlement_batch/index.js';
import { MobileSettlementBatchController } from './settlement_batch.js';

describe('MobileSettlementBatchController (#1738)', () => {
  it('resumes seamlessly from the persisted checkpoint after a mid-batch network failure', async () => {
    const now = 1_700_000_000;
    const coordinator = new SettlementBatchCoordinator({ nowSeconds: () => now });
    const seenEvents: string[] = [];
    const controller = new MobileSettlementBatchController({
      coordinator,
      chunkSize: 2,
      nowSeconds: () => now,
      onEvent: (event) => seenEvents.push(event),
    });

    const opened = await controller.openOrResume({
      batchId: 'mob_bat_1',
      tenantId: 'ten_1',
      currency: 'USDC',
      items: [
        { itemId: 'i1', escrowId: 'e1', beneficiaryId: 'b1', amountMinor: 100 },
        { itemId: 'i2', escrowId: 'e2', beneficiaryId: 'b2', amountMinor: 200 },
        { itemId: 'i3', escrowId: 'e3', beneficiaryId: 'b3', amountMinor: 300 },
        { itemId: 'i4', escrowId: 'e4', beneficiaryId: 'b4', amountMinor: 400 },
      ],
    });
    expect(opened.percentComplete).toBe(0);
    expect(opened.canResume).toBe(true);

    const dispatchedSequences: number[] = [];
    // Simulate a network outage on chunk 2
    await expect(
      controller.resumeRemaining('mob_bat_1', async (itemIds, sequence) => {
        dispatchedSequences.push(sequence);
        if (sequence === 2) throw new Error('offline');
        return Object.fromEntries(itemIds.map((id) => [id, `tx_${id}`]));
      }),
    ).rejects.toThrow('offline');

    // Cached mobile checkpoint reflects chunk 1 committed (50%)
    const mid = await controller.getCachedProgress('mob_bat_1');
    expect(mid).toMatchObject({
      settledItems: 2,
      remainingCount: 2,
      percentComplete: 50,
      nextSequence: 2,
      canResume: true,
    });

    // Resume after network recovery: starts cleanly at sequence 2 without re-running chunk 1
    const done = await controller.resumeRemaining('mob_bat_1', async (itemIds, sequence) => {
      dispatchedSequences.push(sequence);
      return Object.fromEntries(itemIds.map((id) => [id, `tx_${id}`]));
    });
    expect(done).toMatchObject({
      status: 'settled',
      settledItems: 4,
      remainingCount: 0,
      percentComplete: 100,
      canResume: false,
    });
    expect(dispatchedSequences).toEqual([1, 2, 2]);
    expect(seenEvents).toContain('mobile_settlement_batch.settled');
  });
});
