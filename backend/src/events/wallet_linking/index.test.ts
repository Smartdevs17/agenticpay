import { describe, expect, it } from 'vitest';
import {
  InMemoryWalletLinkingStore,
  WalletLinkingService,
  type WalletLinkingEvent,
  type WalletVerificationAdapter,
} from './index.js';

const SIG = 'd'.repeat(64);
const ETH_1 = '0x1111111111111111111111111111111111111111';
const ETH_2 = '0x2222222222222222222222222222222222222222';
const ETH_3 = '0x3333333333333333333333333333333333333333';

describe('WalletLinkingService (#1739)', () => {
  it('links valid wallets while isolating retryable and terminal failures', async () => {
    const events: WalletLinkingEvent[] = [];
    const store = new InMemoryWalletLinkingStore();
    const verifier: WalletVerificationAdapter = {
      async verifyOwnership(_accountId, item) {
        if (item.walletId === 'w_timeout') {
          return { ok: false, code: 'PROVIDER_TIMEOUT', message: 'RPC timed out' };
        }
        return { ok: true };
      },
    };

    const service = new WalletLinkingService({
      store,
      verifier,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      onEvent: (e) => events.push(e),
    });

    const result = await service.linkBatch({
      accountId: 'acc_100',
      idempotencyKey: 'idem_batch_1',
      wallets: [
        {
          walletId: 'w_ok',
          chain: 'ethereum',
          address: ETH_1,
          provider: 'metamask',
          signatureDigest: SIG,
        },
        {
          walletId: 'w_timeout',
          chain: 'polygon',
          address: ETH_2,
          provider: 'walletconnect',
          signatureDigest: SIG,
        },
        {
          walletId: 'w_bad_addr',
          chain: 'ethereum',
          address: 'invalid',
          provider: 'metamask',
          signatureDigest: SIG,
        },
      ],
    });

    expect(result.outcome).toBe('partial_failure');
    expect(result.httpStatus).toBe(207);
    expect(result.linkedCount).toBe(1);
    expect(result.retryableFailureCount).toBe(1);
    expect(result.terminalFailureCount).toBe(1);
    expect(result.retryableWalletIds).toEqual(['w_timeout']);

    const stored = await store.listByAccount('acc_100');
    expect(stored).toHaveLength(1);
    expect(stored[0].walletId).toBe('w_ok');
    expect(events.some((e) => e.type === 'wallet_linking.batch_completed')).toBe(true);

    // Re-submitting the linked wallet is idempotent (already_linked) and conflict on another account fails terminal
    const replay = await service.linkBatch({
      accountId: 'acc_100',
      idempotencyKey: 'idem_batch_2',
      wallets: [
        {
          walletId: 'w_ok',
          chain: 'ethereum',
          address: ETH_1,
          provider: 'metamask',
          signatureDigest: SIG,
        },
        {
          walletId: 'w_new',
          chain: 'arbitrum',
          address: ETH_3,
          provider: 'coinbase_wallet',
          signatureDigest: SIG,
        },
      ],
    });
    expect(replay.outcome).toBe('succeeded');
    expect(replay.alreadyLinkedCount).toBe(1);
    expect(replay.linkedCount).toBe(1);
  });
});
