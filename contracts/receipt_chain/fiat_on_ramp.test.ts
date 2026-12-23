import { describe, expect, it } from 'vitest';
import { FiatOnRampReceiptChain } from './fiat_on_ramp';

describe('contracts/receipt_chain/fiat_on_ramp (#1720)', () => {
  it('appends hash-linked on-ramp settlement receipts and detects tampering', () => {
    let now = 1_700_000_000_000;
    const chain = new FiatOnRampReceiptChain(() => now);

    const r1 = chain.appendSettlement({
      orderId: 'ord-1',
      idempotencyKey: 'k-1',
      tenantId: 'hv-1',
      status: 'settled',
      requestedMinor: 10_000_000,
      settledMinor: 10_000_000,
      failedMinor: 0,
      chunks: [{ chunkId: 'c1', orderId: 'ord-1', amountMinor: 10_000_000, provider: 'p1', txReference: 'tx-1', settledAtMs: now }],
      errors: [],
      replayed: false,
    });

    now += 1_000;
    const r2 = chain.appendSettlement({
      orderId: 'ord-2',
      idempotencyKey: 'k-2',
      tenantId: 'hv-1',
      status: 'partial',
      requestedMinor: 20_000_000,
      settledMinor: 10_000_000,
      failedMinor: 10_000_000,
      chunks: [{ chunkId: 'c2', orderId: 'ord-2', amountMinor: 10_000_000, provider: 'p1', txReference: 'tx-2', settledAtMs: now }],
      errors: ['c3 failed'],
      replayed: false,
    });

    expect(r2.prevHash).toBe(r1.hash);
    expect(chain.verifyIntegrity()).toEqual({ valid: true, brokenAtSequence: null });

    const tampered = [r1, { ...r2, settledMinor: 99_999_999 }];
    expect(chain.verifyIntegrity(tampered)).toEqual({ valid: false, brokenAtSequence: 2 });
  });
});
