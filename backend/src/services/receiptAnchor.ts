import { createHash } from 'node:crypto';

export interface Receipt { id: string; payer: string; payee: string; amount: bigint; currency: string; issuedAt: number; }
export interface ReceiptBatch {
  id: string;
  receiptIds: string[];
  merkleRoot: string;
  previousEntryHash: string | null;
  entryHash: string;
  committedAt: string;
}

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const leaf = (receipt: Receipt) => hash(JSON.stringify([
  receipt.id,
  receipt.payer,
  receipt.payee,
  receipt.amount.toString(),
  receipt.currency,
  receipt.issuedAt,
]));

export function merkleRoot(receipts: Receipt[]): string {
  if (!receipts.length) throw new Error('cannot anchor an empty batch');
  let level = receipts.map(leaf);
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(hash(level[i]! + (level[i + 1] ?? level[i]!)));
    level = next;
  }
  return level[0]!;
}

export class ReceiptAnchorService {
  private readonly batches = new Map<string, ReceiptBatch>();
  private lastEntryHash: string | null = null;

  anchor(id: string, receipts: Receipt[]): ReceiptBatch {
    if (!id || this.batches.has(id)) throw new Error('batch id must be unique');
    const root = merkleRoot(receipts);
    const committedAt = new Date().toISOString();
    const previousEntryHash = this.lastEntryHash;
    const entryHash = hash(JSON.stringify([id, previousEntryHash, root, committedAt]));
    const batch = {
      id,
      receiptIds: receipts.map((receipt) => receipt.id),
      merkleRoot: root,
      previousEntryHash,
      entryHash,
      committedAt,
    };
    this.batches.set(id, batch);
    this.lastEntryHash = entryHash;
    return { ...batch, receiptIds: [...batch.receiptIds] };
  }

  get(id: string) {
    const batch = this.batches.get(id);
    return batch ? { ...batch, receiptIds: [...batch.receiptIds] } : undefined;
  }

  verify(receipts: Receipt[], root: string) { return merkleRoot(receipts) === root; }

  verifyChain(entries: Array<{ batch: ReceiptBatch; receipts: Receipt[] }>): boolean {
    if (entries.length === 0) return false;

    let previousEntryHash: string | null = null;
    for (const { batch, receipts } of entries) {
      const receiptIdsMatch = batch.receiptIds.length === receipts.length
        && batch.receiptIds.every((id, index) => id === receipts[index]?.id);
      if (
        receipts.length === 0
        || batch.previousEntryHash !== previousEntryHash
        || !receiptIdsMatch
        || !this.verify(receipts, batch.merkleRoot)
        || hash(JSON.stringify([batch.id, batch.previousEntryHash, batch.merkleRoot, batch.committedAt])) !== batch.entryHash
      ) return false;

      previousEntryHash = batch.entryHash;
    }

    return true;
  }
}
