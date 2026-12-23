/**
 * Hash-linked receipt-chain attestation for high-volume fiat on-ramp settlements (#1720).
 */

import { createHash } from 'node:crypto';
import type { OnRampOrderOutcome } from '../../workers/src/jobs/fiat_on_ramp';

export interface OnRampReceiptNode {
  readonly sequence: number;
  readonly orderId: string;
  readonly tenantId: string;
  readonly settledMinor: number;
  readonly chunkRefs: readonly string[];
  readonly recordedAtMs: number;
  readonly prevHash: string;
  readonly hash: string;
}

const GENESIS_HASH = '0'.repeat(64);

function computeNodeHash(input: Omit<OnRampReceiptNode, 'hash'>): string {
  const canonical = JSON.stringify({
    sequence: input.sequence,
    orderId: input.orderId,
    tenantId: input.tenantId,
    settledMinor: input.settledMinor,
    chunkRefs: input.chunkRefs,
    recordedAtMs: input.recordedAtMs,
    prevHash: input.prevHash,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export class FiatOnRampReceiptChain {
  private readonly nodes: OnRampReceiptNode[] = [];
  private readonly clock: () => number;

  constructor(clock: () => number = () => Date.now()) {
    this.clock = clock;
  }

  appendSettlement(outcome: OnRampOrderOutcome): OnRampReceiptNode {
    if (outcome.status !== 'settled' && outcome.status !== 'partial') {
      throw new Error(`Cannot append receipt for non-settled order (${outcome.status})`);
    }
    if (outcome.settledMinor <= 0) {
      throw new Error('Cannot append receipt with zero settledMinor');
    }
    const prevHash = this.nodes.length ? this.nodes[this.nodes.length - 1].hash : GENESIS_HASH;
    const base: Omit<OnRampReceiptNode, 'hash'> = {
      sequence: this.nodes.length + 1,
      orderId: outcome.orderId,
      tenantId: outcome.tenantId,
      settledMinor: outcome.settledMinor,
      chunkRefs: outcome.chunks.map((c) => c.txReference),
      recordedAtMs: this.clock(),
      prevHash,
    };
    const node: OnRampReceiptNode = { ...base, hash: computeNodeHash(base) };
    this.nodes.push(node);
    return node;
  }

  verifyIntegrity(nodes: readonly OnRampReceiptNode[] = this.nodes): { valid: boolean; brokenAtSequence: number | null } {
    let expectedPrev = GENESIS_HASH;
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (node.sequence !== i + 1 || node.prevHash !== expectedPrev) {
        return { valid: false, brokenAtSequence: node.sequence };
      }
      const { hash, ...rest } = node;
      if (computeNodeHash(rest) !== hash) {
        return { valid: false, brokenAtSequence: node.sequence };
      }
      expectedPrev = hash;
    }
    return { valid: true, brokenAtSequence: null };
  }

  getChain(): readonly OnRampReceiptNode[] {
    return [...this.nodes];
  }
}
