import { describe, expect, it } from 'vitest';
import {
  WalletLinkingContractError,
  normalizeWalletAddress,
  summarizeWalletLinkBatch,
} from './wallet_linking.js';

const STELLAR_PUB = 'G' + 'A'.repeat(55);
const STELLAR_SEC = 'S' + 'A'.repeat(55);

describe('packages/payment-types/wallet_linking (#1739)', () => {
  it('validates chain addresses and rejects secret keys or mnemonics', () => {
    expect(normalizeWalletAddress('stellar', STELLAR_PUB)).toBe(STELLAR_PUB);
    expect(normalizeWalletAddress('evm', '0xAbCdEf0123456789012345678901234567890aBc')).toBe(
      '0xabcdef0123456789012345678901234567890abc',
    );
    expect(normalizeWalletAddress('solana', '11111111111111111111111111111111')).toBe(
      '11111111111111111111111111111111',
    );

    expect(() => normalizeWalletAddress('stellar', STELLAR_SEC)).toThrowError(
      expect.objectContaining({ code: 'SECRET_MATERIAL_REJECTED', retryable: false }),
    );
    expect(() => normalizeWalletAddress('evm', '0x' + 'a'.repeat(64))).toThrow(WalletLinkingContractError);
    expect(() =>
      normalizeWalletAddress(
        'solana',
        'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
      ),
    ).toThrowError(expect.objectContaining({ code: 'SECRET_MATERIAL_REJECTED' }));
  });

  it('summarizes full success (200), partial failure (207), and total failure (422) with retryable IDs', () => {
    const partial = summarizeWalletLinkBatch(
      { tenantId: 'ten_1', accountId: 'acc_1', challengeId: 'ch_1' },
      [
        { walletId: 'w1', chain: 'stellar', address: STELLAR_PUB, status: 'linked', retryable: false },
        {
          walletId: 'w2',
          chain: 'evm',
          address: '0x' + '1'.repeat(40),
          status: 'failed',
          retryable: true,
          errorCode: 'PROVIDER_UNAVAILABLE',
        },
        {
          walletId: 'w3',
          chain: 'evm',
          address: 'bad',
          status: 'failed',
          retryable: false,
          errorCode: 'INVALID_ADDRESS',
        },
      ],
    );
    expect(partial.outcome).toBe('partial_failure');
    expect(partial.httpStatus).toBe(207);
    expect(partial.linkedCount).toBe(1);
    expect(partial.failedCount).toBe(2);
    expect(partial.retryableWalletIds).toEqual(['w2']);

    const allFailed = summarizeWalletLinkBatch(
      { tenantId: 'ten_1', accountId: 'acc_1', challengeId: 'ch_1' },
      [
        {
          walletId: 'w3',
          chain: 'evm',
          address: 'bad',
          status: 'failed',
          retryable: false,
          errorCode: 'INVALID_ADDRESS',
        },
      ],
    );
    expect(allFailed.outcome).toBe('failed');
    expect(allFailed.httpStatus).toBe(422);
  });
});
