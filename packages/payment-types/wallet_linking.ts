/**
 * Shared wallet linking contract types and partial-failure semantics (#1739).
 *
 * Dependency-free so backend, workers, frontend, and SDKs share identical
 * validation, error classification, and batch outcome aggregation.
 */

export const WALLET_LINKING_PROVIDERS = [
  'metamask',
  'coinbase_wallet',
  'phantom',
  'stellar_freighter',
  'walletconnect',
] as const;

export type WalletLinkingProvider = (typeof WALLET_LINKING_PROVIDERS)[number];

export const WALLET_CHAINS = ['ethereum', 'polygon', 'arbitrum', 'solana', 'stellar'] as const;
export type WalletChain = (typeof WALLET_CHAINS)[number];

export const MAX_WALLET_LINK_BATCH_SIZE = 25;

export interface WalletLinkRequestItem {
  walletId: string;
  chain: WalletChain;
  address: string;
  provider: WalletLinkingProvider;
  signatureDigest: string;
  label?: string;
}

export interface WalletLinkBatchRequest {
  accountId: string;
  idempotencyKey: string;
  wallets: WalletLinkRequestItem[];
}

export type WalletLinkItemStatus =
  | 'linked'
  | 'already_linked'
  | 'failed_retryable'
  | 'failed_terminal';

export type WalletLinkErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_ADDRESS'
  | 'INVALID_SIGNATURE'
  | 'WALLET_CONFLICT'
  | 'PROVIDER_TIMEOUT'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

export const WALLET_LINK_ERROR_HTTP_STATUS: Record<WalletLinkErrorCode, number> = {
  INVALID_INPUT: 400,
  INVALID_ADDRESS: 422,
  INVALID_SIGNATURE: 401,
  WALLET_CONFLICT: 409,
  PROVIDER_TIMEOUT: 504,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
};

export interface WalletLinkItemResult {
  walletId: string;
  chain: WalletChain;
  address: string;
  status: WalletLinkItemStatus;
  retryable: boolean;
  errorCode?: WalletLinkErrorCode;
  errorMessage?: string;
  linkedAt?: string;
}

export type WalletLinkBatchOutcome = 'succeeded' | 'partial_failure' | 'failed';

export interface WalletLinkBatchResult {
  accountId: string;
  idempotencyKey: string;
  outcome: WalletLinkBatchOutcome;
  /** HTTP status code: 200 for full success, 207 for partial failure, 422/502 when all fail. */
  httpStatus: 200 | 207 | 422 | 502;
  total: number;
  linkedCount: number;
  alreadyLinkedCount: number;
  retryableFailureCount: number;
  terminalFailureCount: number;
  results: WalletLinkItemResult[];
  retryableWalletIds: string[];
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export function isRetryableWalletLinkError(code: WalletLinkErrorCode): boolean {
  return code === 'PROVIDER_TIMEOUT' || code === 'RATE_LIMITED' || code === 'INTERNAL_ERROR';
}

export function isValidWalletAddress(chain: WalletChain, address: string): boolean {
  const trimmed = address.trim();
  if (chain === 'ethereum' || chain === 'polygon' || chain === 'arbitrum') {
    return /^0x[0-9a-fA-F]{40}$/.test(trimmed);
  }
  if (chain === 'solana') {
    return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(trimmed);
  }
  if (chain === 'stellar') {
    return /^G[A-Z2-7]{55}$/.test(trimmed);
  }
  return false;
}

export function validateWalletLinkBatchRequest(
  req: WalletLinkBatchRequest,
): { ok: true } | { ok: false; code: WalletLinkErrorCode; message: string } {
  if (!req || typeof req.accountId !== 'string' || !ID_RE.test(req.accountId)) {
    return { ok: false, code: 'INVALID_INPUT', message: 'accountId must be a valid identifier' };
  }
  if (typeof req.idempotencyKey !== 'string' || !ID_RE.test(req.idempotencyKey)) {
    return { ok: false, code: 'INVALID_INPUT', message: 'idempotencyKey must be a valid identifier' };
  }
  if (!Array.isArray(req.wallets) || req.wallets.length === 0) {
    return { ok: false, code: 'INVALID_INPUT', message: 'wallets must be a non-empty array' };
  }
  if (req.wallets.length > MAX_WALLET_LINK_BATCH_SIZE) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: `wallets batch cannot exceed ${MAX_WALLET_LINK_BATCH_SIZE} items`,
    };
  }
  return { ok: true };
}

export function validateWalletLinkItem(
  item: WalletLinkRequestItem,
): { ok: true } | { ok: false; code: WalletLinkErrorCode; message: string } {
  if (!item || typeof item.walletId !== 'string' || !ID_RE.test(item.walletId)) {
    return { ok: false, code: 'INVALID_INPUT', message: 'walletId must be a valid identifier' };
  }
  if (!WALLET_CHAINS.includes(item.chain)) {
    return { ok: false, code: 'INVALID_INPUT', message: `Unsupported chain: ${String(item.chain)}` };
  }
  if (!WALLET_LINKING_PROVIDERS.includes(item.provider)) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: `Unsupported provider: ${String(item.provider)}`,
    };
  }
  if (typeof item.address !== 'string' || !isValidWalletAddress(item.chain, item.address)) {
    return {
      ok: false,
      code: 'INVALID_ADDRESS',
      message: `Invalid ${item.chain} address for wallet ${item.walletId}`,
    };
  }
  if (typeof item.signatureDigest !== 'string' || !SHA256_RE.test(item.signatureDigest)) {
    return {
      ok: false,
      code: 'INVALID_SIGNATURE',
      message: 'signatureDigest must be a 64-char hex SHA-256 digest',
    };
  }
  return { ok: true };
}

export function summarizeWalletLinkBatch(
  accountId: string,
  idempotencyKey: string,
  results: WalletLinkItemResult[],
): WalletLinkBatchResult {
  let linkedCount = 0;
  let alreadyLinkedCount = 0;
  let retryableFailureCount = 0;
  let terminalFailureCount = 0;
  const retryableWalletIds: string[] = [];

  for (const item of results) {
    if (item.status === 'linked') {
      linkedCount += 1;
    } else if (item.status === 'already_linked') {
      alreadyLinkedCount += 1;
    } else if (item.status === 'failed_retryable') {
      retryableFailureCount += 1;
      retryableWalletIds.push(item.walletId);
    } else {
      terminalFailureCount += 1;
    }
  }

  const successCount = linkedCount + alreadyLinkedCount;
  const failureCount = retryableFailureCount + terminalFailureCount;

  let outcome: WalletLinkBatchOutcome;
  let httpStatus: 200 | 207 | 422 | 502;

  if (failureCount === 0) {
    outcome = 'succeeded';
    httpStatus = 200;
  } else if (successCount > 0) {
    outcome = 'partial_failure';
    httpStatus = 207;
  } else {
    outcome = 'failed';
    httpStatus = retryableFailureCount > 0 ? 502 : 422;
  }

  return {
    accountId,
    idempotencyKey,
    outcome,
    httpStatus,
    total: results.length,
    linkedCount,
    alreadyLinkedCount,
    retryableFailureCount,
    terminalFailureCount,
    results,
    retryableWalletIds,
  };
}
