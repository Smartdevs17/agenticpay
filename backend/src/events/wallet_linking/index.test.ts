import { describe, expect, it } from 'vitest';
import {
  InMemoryWalletLinkStore,
  WalletLinkingService,
  createWalletLinkingEvents,
  type WalletProofVerifier,
} from './index.js';

const STELLAR_1 = 'G' + 'A'.repeat(55);
const STELLAR_SEC = 'S' + 'B'.repeat(55);
const EVM_1 = '0x1111111111111111111111111111111111111111';
const EVM_2 = '0x2222222222222222222222222222222222222222';
const SOL_1 = '11111111111111111111111111111111';

describe('WalletLinkingService with partial-failure semantics (#1739)', () => {
  it('commits valid wallets while isolating terminal and retryable failures into a 207 partial_failure response', async () => {
    const store = new InMemoryWalletLinkStore();
    await store.save({
      tenantId: 'ten_1',
      accountId: 'acc_other',
      chain: 'evm',
      address: EVM_2,
      label: null,
      linkedAt: 1_699_999_000,
    });

    let solAttempts = 0;
    const verifier: WalletProofVerifier = {
      async verify({ chain, proofSignature }) {
        if (chain === 'solana') {
          solAttempts += 1;
          if (solAttempts === 1) throw new Error('RPC verification timeout');
        }
        return { valid: proofSignature.startsWith('sig_valid_') };
      },
    };

    const events = createWalletLinkingEvents(() => {});
    const service = new WalletLinkingService({
      store,
      verifier,
      events,
      concurrency: 2,
      nowSeconds: () => 1_700_000_000,
    });

    const batch = await service.linkBatch({
      tenantId: 'ten_1',
      accountId: 'acc_1',
      challengeId: 'ch_1',
      correlationId: 'corr_1',
      wallets: [
        { walletId: 'w_ok', chain: 'stellar', address: STELLAR_1, proofSignature: 'sig_valid_stellar_001' },
        { walletId: 'w_sig_bad', chain: 'evm', address: EVM_1, proofSignature: 'sig_bad_signature_001' },
        { walletId: 'w_other_owner', chain: 'evm', address: EVM_2, proofSignature: 'sig_valid_evm_002' },
        { walletId: 'w_secret', chain: 'stellar', address: STELLAR_SEC, proofSignature: 'sig_valid_sec_003' },
        { walletId: 'w_transient', chain: 'solana', address: SOL_1, proofSignature: 'sig_valid_sol_004' },
      ],
    });

    expect(batch.outcome).toBe('partial_failure');
    expect(batch.httpStatus).toBe(207);
    expect(batch.linkedCount).toBe(1);
    expect(batch.failedCount).toBe(4);
    expect(batch.retryableWalletIds).toEqual(['w_transient']);

    // Secret key is never echoed back in outcomes
    const secretOutcome = batch.results.find((r) => r.walletId === 'w_secret');
    expect(secretOutcome).toMatchObject({
      status: 'failed',
      errorCode: 'SECRET_MATERIAL_REJECTED',
      address: '[REDACTED]',
      retryable: false,
    });

    // Retry only the retryable wallet plus re-sending already linked wallet succeeds (200)
    const retry = await service.linkBatch({
      tenantId: 'ten_1',
      accountId: 'acc_1',
      challengeId: 'ch_2',
      wallets: [
        { walletId: 'w_ok', chain: 'stellar', address: STELLAR_1, proofSignature: 'sig_valid_stellar_001' },
        { walletId: 'w_transient', chain: 'solana', address: SOL_1, proofSignature: 'sig_valid_sol_004' },
      ],
    });
    expect(retry.outcome).toBe('succeeded');
    expect(retry.httpStatus).toBe(200);
    expect(retry.alreadyLinkedCount).toBe(1);
    expect(retry.linkedCount).toBe(1);
    expect(retry.failedCount).toBe(0);

    const linked = await store.listByAccount('ten_1', 'acc_1');
    expect(linked).toHaveLength(2);
    expect(events.snapshot()['wallet_linking.batch_completed']).toBe(2);
  });

  it('flags duplicate addresses in the same batch without failing the first occurrence', async () => {
    const service = new WalletLinkingService();
    const res = await service.linkBatch({
      tenantId: 'ten_1',
      accountId: 'acc_1',
      challengeId: 'ch_dup',
      wallets: [
        { walletId: 'w1', chain: 'evm', address: EVM_1.toUpperCase().replace('0X', '0x'), proofSignature: 'sig_first_valid_123' },
        { walletId: 'w2', chain: 'evm', address: EVM_1, proofSignature: 'sig_second_valid_123' },
      ],
    });

    expect(res.outcome).toBe('partial_failure');
    expect(res.linkedCount).toBe(1);
    expect(res.results[1]).toMatchObject({
      walletId: 'w2',
      status: 'failed',
      errorCode: 'DUPLICATE_WALLET_IN_BATCH',
      retryable: false,
    });
  });
});
