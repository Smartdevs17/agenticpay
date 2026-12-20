import { describe, expect, it } from 'vitest';
import {
  isValidWalletAddress,
  summarizeWalletLinkBatch,
  validateWalletLinkBatchRequest,
  validateWalletLinkItem,
} from './wallet_linking.js';

const SIG = 'c'.repeat(64);
const ETH_ADDR = '0x1234567890abcdef1234567890abcdef12345678';

describe('wallet_linking payment-types (#1739)', () => {
  it('validates chain-specific wallet addresses and request items', () => {
    expect(isValidWalletAddress('ethereum', ETH_ADDR)).toBe(true);
    expect(isValidWalletAddress('ethereum', 'not-an-address')).toBe(false);
    expect(
      isValidWalletAddress('stellar', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'),
    ).toBe(true);

    expect(
      validateWalletLinkBatchRequest({
        accountId: 'acc_1',
        idempotencyKey: 'idem_1',
        wallets: [
          {
            walletId: 'w_1',
            chain: 'ethereum',
            address: ETH_ADDR,
            provider: 'metamask',
            signatureDigest: SIG,
          },
        ],
      }),
    ).toEqual({ ok: true });

    const badItem = validateWalletLinkItem({
      walletId: 'w_2',
      chain: 'ethereum',
      address: 'bad',
      provider: 'metamask',
      signatureDigest: SIG,
    });
    expect(badItem.ok).toBe(false);
  });

  it('aggregates partial-failure batches with 207 Multi-Status and retryable ids', () => {
    const summary = summarizeWalletLinkBatch('acc_1', 'idem_1', [
      {
        walletId: 'w_1',
        chain: 'ethereum',
        address: ETH_ADDR,
        status: 'linked',
        retryable: false,
      },
      {
        walletId: 'w_2',
        chain: 'polygon',
        address: ETH_ADDR,
        status: 'failed_retryable',
        retryable: true,
        errorCode: 'PROVIDER_TIMEOUT',
      },
      {
        walletId: 'w_3',
        chain: 'ethereum',
        address: 'bad',
        status: 'failed_terminal',
        retryable: false,
        errorCode: 'INVALID_ADDRESS',
      },
    ]);

    expect(summary.outcome).toBe('partial_failure');
    expect(summary.httpStatus).toBe(207);
    expect(summary.linkedCount).toBe(1);
    expect(summary.retryableFailureCount).toBe(1);
    expect(summary.terminalFailureCount).toBe(1);
    expect(summary.retryableWalletIds).toEqual(['w_2']);
  });
});
