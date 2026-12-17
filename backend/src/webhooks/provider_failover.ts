import { getAddress, verifyTypedData } from 'ethers';

export interface ProviderFailoverIntent {
  paymentId: string;
  fromProvider: string;
  toProvider: string;
  nonce: string;
  deadline: number;
  executor: string;
}

export interface ProviderFailoverDomain {
  chainId: number;
  contractAddress: string;
}

export class ProviderFailoverIntentError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'ProviderFailoverIntentError';
  }
}

const TYPES = {
  FailoverIntent: [
    { name: 'paymentId', type: 'bytes32' },
    { name: 'fromProvider', type: 'bytes32' },
    { name: 'toProvider', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
    { name: 'executor', type: 'address' },
  ],
};

function isBytes32(value: string): boolean {
  return /^0x[0-9a-fA-F]{64}$/.test(value);
}

/**
 * Verifies an EIP-712 failover intent before a webhook may trigger failover.
 * The nonce callback must atomically compare-and-consume the contract nonce.
 */
export async function verifyProviderFailoverIntent(input: {
  intent: ProviderFailoverIntent;
  signature: string;
  domain: ProviderFailoverDomain;
  authorizedSigner: string;
  expectedNonce: string;
  now?: number;
  consumeNonce: (nonce: string) => Promise<boolean>;
}): Promise<ProviderFailoverIntent> {
  const { intent } = input;
  if (
    !isBytes32(intent.paymentId) ||
    !isBytes32(intent.fromProvider) ||
    !isBytes32(intent.toProvider) ||
    intent.fromProvider.toLowerCase() === intent.toProvider.toLowerCase() ||
    !/^(0|[1-9]\d*)$/.test(intent.nonce) ||
    !Number.isSafeInteger(intent.deadline) ||
    !Number.isSafeInteger(input.domain.chainId) ||
    input.domain.chainId <= 0
  ) {
    throw new ProviderFailoverIntentError('Malformed failover intent', 'FAILOVER_INTENT_MALFORMED');
  }
  if (intent.nonce !== input.expectedNonce) {
    throw new ProviderFailoverIntentError('Failover intent nonce is stale', 'FAILOVER_INTENT_REPLAY');
  }

  const nowSeconds = Math.floor((input.now ?? Date.now()) / 1000);
  if (intent.deadline <= nowSeconds) {
    throw new ProviderFailoverIntentError('Failover intent has expired', 'FAILOVER_INTENT_EXPIRED');
  }
  if (intent.deadline > nowSeconds + 60 * 60) {
    throw new ProviderFailoverIntentError('Failover intent lifetime exceeds one hour', 'FAILOVER_INTENT_TOO_LONG_LIVED');
  }

  let signer: string;
  try {
    signer = verifyTypedData(
      {
        name: 'AgenticPayProviderFailover',
        version: '1',
        chainId: input.domain.chainId,
        verifyingContract: getAddress(input.domain.contractAddress),
      },
      TYPES,
      { ...intent, executor: getAddress(intent.executor) },
      input.signature,
    );
  } catch {
    throw new ProviderFailoverIntentError('Invalid failover intent signature', 'FAILOVER_INTENT_INVALID');
  }
  if (getAddress(signer) !== getAddress(input.authorizedSigner)) {
    throw new ProviderFailoverIntentError('Failover intent signer is not authorized', 'FAILOVER_INTENT_INVALID');
  }

  if (!(await input.consumeNonce(intent.nonce))) {
    throw new ProviderFailoverIntentError('Failover intent nonce was already consumed', 'FAILOVER_INTENT_REPLAY');
  }
  return intent;
}
