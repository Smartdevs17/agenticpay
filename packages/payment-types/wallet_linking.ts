/**
 * Shared wallet-linking contract with partial-failure semantics (#1739).
 *
 * Callers link one or more external wallets (`stellar`, `evm`, `solana`) in a
 * single request. Validation enforces public-address syntax per chain, refuses
 * secret keys or seed phrases outright, and summarizes mixed outcomes into
 * `succeeded` (`200`), `partial_failure` (`207`), or `failed` (`422`), listing
 * the exact `retryableWalletIds` so clients retry only transient failures.
 */

export const WALLET_CHAINS = ['stellar', 'evm', 'solana'] as const;
export type WalletChain = (typeof WALLET_CHAINS)[number];

export const MAX_WALLET_LINK_BATCH_SIZE = 50;

export type WalletLinkErrorCode =
  | 'INVALID_BATCH'
  | 'INVALID_CHAIN'
  | 'INVALID_ADDRESS'
  | 'SECRET_MATERIAL_REJECTED'
  | 'DUPLICATE_WALLET_IN_BATCH'
  | 'SIGNATURE_MISMATCH'
  | 'WALLET_OWNED_BY_OTHER_ACCOUNT'
  | 'PROVIDER_UNAVAILABLE'
  | 'VERIFICATION_TIMEOUT';

export const RETRYABLE_WALLET_LINK_ERRORS: ReadonlySet<WalletLinkErrorCode> = new Set([
  'PROVIDER_UNAVAILABLE',
  'VERIFICATION_TIMEOUT',
]);

export interface WalletLinkItemInput {
  /** Caller-assigned correlation id for this wallet entry in the batch. */
  walletId: string;
  chain: WalletChain;
  /** Public address only; secret keys and seeds are strictly rejected. */
  address: string;
  /** Proof-of-possession signature over the linking challenge. */
  proofSignature: string;
  label?: string;
}

export interface WalletLinkBatchRequest {
  tenantId: string;
  accountId: string;
  challengeId: string;
  wallets: readonly WalletLinkItemInput[];
  correlationId?: string;
}

export type WalletLinkItemStatus = 'linked' | 'already_linked' | 'failed';

export interface WalletLinkItemOutcome {
  walletId: string;
  chain: string;
  address: string;
  status: WalletLinkItemStatus;
  retryable: boolean;
  linkedAt?: number;
  errorCode?: WalletLinkErrorCode;
  errorMessage?: string;
}

export type WalletLinkBatchOutcome = 'succeeded' | 'partial_failure' | 'failed';

export interface WalletLinkBatchResult {
  tenantId: string;
  accountId: string;
  challengeId: string;
  outcome: WalletLinkBatchOutcome;
  httpStatus: 200 | 207 | 422;
  totalCount: number;
  linkedCount: number;
  alreadyLinkedCount: number;
  failedCount: number;
  retryableWalletIds: string[];
  results: WalletLinkItemOutcome[];
}

export class WalletLinkingContractError extends Error {
  readonly code: WalletLinkErrorCode;
  readonly retryable: boolean;

  constructor(code: WalletLinkErrorCode, message: string) {
    super(message);
    this.name = 'WalletLinkingContractError';
    this.code = code;
    this.retryable = RETRYABLE_WALLET_LINK_ERRORS.has(code);
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CHAIN_SET = new Set<string>(WALLET_CHAINS);
const STELLAR_PUBLIC = /^G[A-Z2-7]{55}$/;
const STELLAR_SECRET = /^S[A-Z2-7]{55}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX_PRIVATE_KEY = /^(0x)?[0-9a-fA-F]{64}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MNEMONIC_WORDS = /^([a-z]{3,12}\s+){11,23}[a-z]{3,12}$/i;

export function looksLikeSecretMaterial(raw: string): boolean {
  const trimmed = raw.trim();
  if (STELLAR_SECRET.test(trimmed)) return true;
  if (HEX_PRIVATE_KEY.test(trimmed)) return true;
  if (MNEMONIC_WORDS.test(trimmed)) return true;
  return false;
}

export function normalizeWalletAddress(chain: WalletChain, rawAddress: string): string {
  const trimmed = rawAddress.trim();
  if (looksLikeSecretMaterial(trimmed)) {
    throw new WalletLinkingContractError(
      'SECRET_MATERIAL_REJECTED',
      'secret keys or mnemonic phrases must never be submitted for wallet linking',
    );
  }

  if (chain === 'stellar') {
    if (!STELLAR_PUBLIC.test(trimmed)) {
      throw new WalletLinkingContractError(
        'INVALID_ADDRESS',
        'stellar address must be a 56-character G... public key',
      );
    }
    return trimmed;
  }

  if (chain === 'evm') {
    if (!EVM_ADDRESS.test(trimmed)) {
      throw new WalletLinkingContractError(
        'INVALID_ADDRESS',
        'evm address must be a 0x-prefixed 40-hex-character address',
      );
    }
    return trimmed.toLowerCase();
  }

  if (chain === 'solana') {
    if (!SOLANA_ADDRESS.test(trimmed)) {
      throw new WalletLinkingContractError(
        'INVALID_ADDRESS',
        'solana address must be a 32-44 character base58 public key',
      );
    }
    return trimmed;
  }

  throw new WalletLinkingContractError('INVALID_CHAIN', `unsupported wallet chain "${String(chain)}"`);
}

export function validateWalletBatchEnvelope(request: WalletLinkBatchRequest): void {
  if (!SAFE_ID.test(request.tenantId) || !SAFE_ID.test(request.accountId) || !SAFE_ID.test(request.challengeId)) {
    throw new WalletLinkingContractError(
      'INVALID_BATCH',
      'tenantId, accountId, and challengeId must be valid identifiers',
    );
  }
  if (!Array.isArray(request.wallets) || request.wallets.length === 0 || request.wallets.length > MAX_WALLET_LINK_BATCH_SIZE) {
    throw new WalletLinkingContractError(
      'INVALID_BATCH',
      `wallets must contain between 1 and ${MAX_WALLET_LINK_BATCH_SIZE} entries`,
    );
  }
}

export function validateWalletItemInput(item: WalletLinkItemInput): {
  walletId: string;
  chain: WalletChain;
  normalizedAddress: string;
  proofSignature: string;
  label: string | null;
} {
  if (!SAFE_ID.test(item.walletId)) {
    throw new WalletLinkingContractError('INVALID_BATCH', 'walletId must be a valid identifier');
  }
  if (!CHAIN_SET.has(item.chain)) {
    throw new WalletLinkingContractError('INVALID_CHAIN', `unsupported chain "${String(item.chain)}"`);
  }
  const normalizedAddress = normalizeWalletAddress(item.chain, item.address);
  const sig = item.proofSignature.trim();
  if (sig.length < 16 || sig.length > 512) {
    throw new WalletLinkingContractError(
      'SIGNATURE_MISMATCH',
      'proofSignature must be 16-512 characters',
    );
  }
  return {
    walletId: item.walletId,
    chain: item.chain,
    normalizedAddress,
    proofSignature: sig,
    label: item.label ? item.label.trim().slice(0, 80) : null,
  };
}

export function summarizeWalletLinkBatch(
  request: Pick<WalletLinkBatchRequest, 'tenantId' | 'accountId' | 'challengeId'>,
  results: readonly WalletLinkItemOutcome[],
): WalletLinkBatchResult {
  let linkedCount = 0;
  let alreadyLinkedCount = 0;
  let failedCount = 0;
  const retryableWalletIds: string[] = [];

  for (const r of results) {
    if (r.status === 'linked') linkedCount += 1;
    else if (r.status === 'already_linked') alreadyLinkedCount += 1;
    else {
      failedCount += 1;
      if (r.retryable) retryableWalletIds.push(r.walletId);
    }
  }

  const succeededCount = linkedCount + alreadyLinkedCount;
  let outcome: WalletLinkBatchOutcome;
  let httpStatus: 200 | 207 | 422;

  if (failedCount === 0) {
    outcome = 'succeeded';
    httpStatus = 200;
  } else if (succeededCount > 0) {
    outcome = 'partial_failure';
    httpStatus = 207;
  } else {
    outcome = 'failed';
    httpStatus = 422;
  }

  return {
    tenantId: request.tenantId,
    accountId: request.accountId,
    challengeId: request.challengeId,
    outcome,
    httpStatus,
    totalCount: results.length,
    linkedCount,
    alreadyLinkedCount,
    failedCount,
    retryableWalletIds,
    results: results.map((r) => ({ ...r })),
  };
}
