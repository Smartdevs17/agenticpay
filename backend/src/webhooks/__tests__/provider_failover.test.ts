import { Wallet } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import {
  ProviderFailoverIntentError,
  verifyProviderFailoverIntent,
  type ProviderFailoverIntent,
} from '../provider_failover.js';

const now = 1_800_000_000_000;
const domain = {
  name: 'AgenticPayProviderFailover',
  version: '1',
  chainId: 8453,
  verifyingContract: '0x0000000000000000000000000000000000000001',
};
const types = {
  FailoverIntent: [
    { name: 'paymentId', type: 'bytes32' },
    { name: 'fromProvider', type: 'bytes32' },
    { name: 'toProvider', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'executor', type: 'address' },
  ],
};

describe('verifyProviderFailoverIntent', () => {
  async function signedIntent() {
    const wallet = Wallet.createRandom();
    const intent: ProviderFailoverIntent = {
      paymentId: `0x${'1'.repeat(64)}`,
      fromProvider: `0x${'2'.repeat(64)}`,
      toProvider: `0x${'3'.repeat(64)}`,
      nonce: '0',
      deadline: Math.floor(now / 1000) + 60,
      executor: '0x0000000000000000000000000000000000000002',
    };
    const signature = await wallet.signTypedData(domain, types, intent);
    return { wallet, intent, signature };
  }

  it('accepts a valid scoped intent and atomically consumes its nonce', async () => {
    const { wallet, intent, signature } = await signedIntent();
    const consumeNonce = vi.fn().mockResolvedValue(true);

    await expect(verifyProviderFailoverIntent({
      intent,
      signature,
      domain: { chainId: domain.chainId, contractAddress: domain.verifyingContract },
      authorizedSigner: wallet.address,
      expectedNonce: '0',
      now,
      consumeNonce,
    })).resolves.toEqual(intent);
    expect(consumeNonce).toHaveBeenCalledWith('0');
  });

  it('rejects expired, wrong-signer, and already-consumed intents', async () => {
    const { wallet, intent, signature } = await signedIntent();
    const args = {
      intent,
      signature,
      domain: { chainId: domain.chainId, contractAddress: domain.verifyingContract },
      authorizedSigner: Wallet.createRandom().address,
      expectedNonce: '0',
      now,
      consumeNonce: vi.fn().mockResolvedValue(true),
    };

    await expect(verifyProviderFailoverIntent(args)).rejects.toMatchObject({
      code: 'FAILOVER_INTENT_INVALID',
    } satisfies Partial<ProviderFailoverIntentError>);
    await expect(verifyProviderFailoverIntent({
      ...args,
      authorizedSigner: wallet.address,
      intent: { ...intent, deadline: Math.floor(now / 1000) },
    })).rejects.toMatchObject({ code: 'FAILOVER_INTENT_EXPIRED' });
    await expect(verifyProviderFailoverIntent({
      ...args,
      authorizedSigner: wallet.address,
      consumeNonce: vi.fn().mockResolvedValue(false),
    })).rejects.toMatchObject({ code: 'FAILOVER_INTENT_REPLAY' });
  });
});
