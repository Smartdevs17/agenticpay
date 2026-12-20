/**
 * Wallet linking service and observability events with partial-failure semantics (#1739).
 *
 * Processes multi-wallet link batches with bounded concurrency and per-wallet
 * error isolation:
 *
 * - Valid wallets link and persist even when sibling entries fail validation,
 *   signature verification, ownership checks, or experience transient RPC errors.
 * - Already-linked wallets belonging to the same `(tenantId, accountId)` succeed
 *   idempotently as `already_linked`.
 * - Terminal failures (`INVALID_ADDRESS`, `SECRET_MATERIAL_REJECTED`,
 *   `SIGNATURE_MISMATCH`, `WALLET_OWNED_BY_OTHER_ACCOUNT`) are marked
 *   `retryable: false`; transient failures (`PROVIDER_UNAVAILABLE`,
 *   `VERIFICATION_TIMEOUT`) are marked `retryable: true` and listed in
 *   `retryableWalletIds`.
 * - Every batch and item emits structured JSON `wallet_linking.*` events and
 *   updates counters.
 */
import {
  RETRYABLE_WALLET_LINK_ERRORS,
  WalletLinkingContractError,
  summarizeWalletLinkBatch,
  validateWalletBatchEnvelope,
  validateWalletItemInput,
  type WalletChain,
  type WalletLinkBatchRequest,
  type WalletLinkBatchResult,
  type WalletLinkErrorCode,
  type WalletLinkItemInput,
  type WalletLinkItemOutcome,
} from '../../../../packages/payment-types/wallet_linking.js';

export interface LinkedWalletRecord {
  tenantId: string;
  accountId: string;
  chain: WalletChain;
  address: string;
  label: string | null;
  linkedAt: number;
}

export interface WalletLinkStore {
  findByAddress(tenantId: string, chain: WalletChain, address: string): Promise<LinkedWalletRecord | null>;
  save(record: LinkedWalletRecord): Promise<void>;
  listByAccount(tenantId: string, accountId: string): Promise<LinkedWalletRecord[]>;
}

export class InMemoryWalletLinkStore implements WalletLinkStore {
  private readonly records = new Map<string, LinkedWalletRecord>();

  private key(tenantId: string, chain: WalletChain, address: string): string {
    return `${tenantId}:${chain}:${address}`;
  }

  async findByAddress(
    tenantId: string,
    chain: WalletChain,
    address: string,
  ): Promise<LinkedWalletRecord | null> {
    const rec = this.records.get(this.key(tenantId, chain, address));
    return rec ? { ...rec } : null;
  }

  async save(record: LinkedWalletRecord): Promise<void> {
    this.records.set(this.key(record.tenantId, record.chain, record.address), { ...record });
  }

  async listByAccount(tenantId: string, accountId: string): Promise<LinkedWalletRecord[]> {
    const out: LinkedWalletRecord[] = [];
    for (const rec of this.records.values()) {
      if (rec.tenantId === tenantId && rec.accountId === accountId) out.push({ ...rec });
    }
    return out;
  }
}

export interface WalletProofVerifier {
  verify(params: {
    tenantId: string;
    accountId: string;
    challengeId: string;
    chain: WalletChain;
    address: string;
    proofSignature: string;
  }): Promise<{ valid: boolean; reason?: string }>;
}

export interface WalletLinkingEvents {
  emit(event: string, fields: Record<string, unknown>): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createWalletLinkingEvents(
  write: (line: string) => void = (line) => console.info(line),
): WalletLinkingEvents {
  const counters = new Map<string, number>();
  return {
    emit(event, fields) {
      counters.set(event, (counters.get(event) ?? 0) + 1);
      try {
        write(JSON.stringify({ service: 'wallet-linking', event, ...fields }));
      } catch {
        // Telemetry errors must never disrupt wallet linking.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

export interface WalletLinkingServiceOptions {
  store?: WalletLinkStore;
  verifier?: WalletProofVerifier;
  events?: WalletLinkingEvents;
  concurrency?: number;
  nowSeconds?: () => number;
}

class DefaultProofVerifier implements WalletProofVerifier {
  async verify(params: { proofSignature: string }): Promise<{ valid: boolean }> {
    return { valid: params.proofSignature.startsWith('sig_') };
  }
}

function classifyVerifierError(error: unknown): { code: WalletLinkErrorCode; message: string } {
  if (error instanceof WalletLinkingContractError) {
    return { code: error.code, message: error.message };
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (/timeout/i.test(msg)) {
    return { code: 'VERIFICATION_TIMEOUT', message: msg };
  }
  return { code: 'PROVIDER_UNAVAILABLE', message: msg };
}

export class WalletLinkingService {
  readonly store: WalletLinkStore;
  private readonly verifier: WalletProofVerifier;
  readonly events: WalletLinkingEvents;
  private readonly concurrency: number;
  private readonly nowSeconds: () => number;

  constructor(options: WalletLinkingServiceOptions = {}) {
    this.store = options.store ?? new InMemoryWalletLinkStore();
    this.verifier = options.verifier ?? new DefaultProofVerifier();
    this.events = options.events ?? createWalletLinkingEvents(() => {});
    this.concurrency = Math.max(1, Math.min(16, options.concurrency ?? 4));
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  async linkBatch(request: WalletLinkBatchRequest): Promise<WalletLinkBatchResult> {
    validateWalletBatchEnvelope(request);

    this.events.emit('wallet_linking.batch_started', {
      tenantId: request.tenantId,
      accountId: request.accountId,
      challengeId: request.challengeId,
      count: request.wallets.length,
      correlationId: request.correlationId,
    });

    const results: WalletLinkItemOutcome[] = new Array(request.wallets.length);
    const seenAddresses = new Set<string>();
    const prevalidated: Array<{
      index: number;
      item: WalletLinkItemInput;
      validated?: ReturnType<typeof validateWalletItemInput>;
    }> = [];

    for (let i = 0; i < request.wallets.length; i += 1) {
      const item = request.wallets[i]!;
      try {
        const validated = validateWalletItemInput(item);
        const dedupKey = `${validated.chain}:${validated.normalizedAddress}`;
        if (seenAddresses.has(dedupKey)) {
          const outcome: WalletLinkItemOutcome = {
            walletId: item.walletId,
            chain: validated.chain,
            address: validated.normalizedAddress,
            status: 'failed',
            retryable: false,
            errorCode: 'DUPLICATE_WALLET_IN_BATCH',
            errorMessage: 'wallet address appears multiple times in the same batch',
          };
          results[i] = outcome;
          this.events.emit('wallet_linking.wallet_failed', {
            tenantId: request.tenantId,
            walletId: item.walletId,
            errorCode: outcome.errorCode,
            retryable: false,
            correlationId: request.correlationId,
          });
        } else {
          seenAddresses.add(dedupKey);
          prevalidated.push({ index: i, item, validated });
        }
      } catch (error) {
        const code: WalletLinkErrorCode =
          error instanceof WalletLinkingContractError ? error.code : 'INVALID_BATCH';
        const message = error instanceof Error ? error.message : 'invalid wallet input';
        const retryable = RETRYABLE_WALLET_LINK_ERRORS.has(code);
        results[i] = {
          walletId: item.walletId,
          chain: String(item.chain),
          address: code === 'SECRET_MATERIAL_REJECTED' ? '[REDACTED]' : String(item.address ?? ''),
          status: 'failed',
          retryable,
          errorCode: code,
          errorMessage: message,
        };
        this.events.emit('wallet_linking.wallet_failed', {
          tenantId: request.tenantId,
          walletId: item.walletId,
          errorCode: code,
          retryable,
          correlationId: request.correlationId,
        });
      }
    }

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < prevalidated.length) {
        const slot = prevalidated[cursor++];
        if (!slot?.validated) continue;
        results[slot.index] = await this.processSingle(request, slot.validated);
      }
    };

    const workers = Array.from(
      { length: Math.min(this.concurrency, prevalidated.length) },
      () => worker(),
    );
    await Promise.all(workers);

    const summary = summarizeWalletLinkBatch(request, results);
    this.events.emit('wallet_linking.batch_completed', {
      tenantId: request.tenantId,
      accountId: request.accountId,
      outcome: summary.outcome,
      httpStatus: summary.httpStatus,
      linkedCount: summary.linkedCount,
      alreadyLinkedCount: summary.alreadyLinkedCount,
      failedCount: summary.failedCount,
      retryableCount: summary.retryableWalletIds.length,
      correlationId: request.correlationId,
    });
    return summary;
  }

  private async processSingle(
    request: WalletLinkBatchRequest,
    validated: ReturnType<typeof validateWalletItemInput>,
  ): Promise<WalletLinkItemOutcome> {
    const existing = await this.store.findByAddress(
      request.tenantId,
      validated.chain,
      validated.normalizedAddress,
    );
    if (existing) {
      if (existing.accountId === request.accountId) {
        this.events.emit('wallet_linking.wallet_already_linked', {
          tenantId: request.tenantId,
          accountId: request.accountId,
          walletId: validated.walletId,
          chain: validated.chain,
          correlationId: request.correlationId,
        });
        return {
          walletId: validated.walletId,
          chain: validated.chain,
          address: validated.normalizedAddress,
          status: 'already_linked',
          retryable: false,
          linkedAt: existing.linkedAt,
        };
      }
      this.events.emit('wallet_linking.wallet_failed', {
        tenantId: request.tenantId,
        walletId: validated.walletId,
        chain: validated.chain,
        errorCode: 'WALLET_OWNED_BY_OTHER_ACCOUNT',
        retryable: false,
        correlationId: request.correlationId,
      });
      return {
        walletId: validated.walletId,
        chain: validated.chain,
        address: validated.normalizedAddress,
        status: 'failed',
        retryable: false,
        errorCode: 'WALLET_OWNED_BY_OTHER_ACCOUNT',
        errorMessage: 'wallet is already linked to a different account',
      };
    }

    try {
      const check = await this.verifier.verify({
        tenantId: request.tenantId,
        accountId: request.accountId,
        challengeId: request.challengeId,
        chain: validated.chain,
        address: validated.normalizedAddress,
        proofSignature: validated.proofSignature,
      });
      if (!check.valid) {
        this.events.emit('wallet_linking.wallet_failed', {
          tenantId: request.tenantId,
          walletId: validated.walletId,
          chain: validated.chain,
          errorCode: 'SIGNATURE_MISMATCH',
          retryable: false,
          correlationId: request.correlationId,
        });
        return {
          walletId: validated.walletId,
          chain: validated.chain,
          address: validated.normalizedAddress,
          status: 'failed',
          retryable: false,
          errorCode: 'SIGNATURE_MISMATCH',
          errorMessage: check.reason ?? 'wallet proof-of-possession signature failed verification',
        };
      }
    } catch (error) {
      const classified = classifyVerifierError(error);
      const retryable = RETRYABLE_WALLET_LINK_ERRORS.has(classified.code);
      this.events.emit('wallet_linking.wallet_failed', {
        tenantId: request.tenantId,
        walletId: validated.walletId,
        chain: validated.chain,
        errorCode: classified.code,
        retryable,
        correlationId: request.correlationId,
      });
      return {
        walletId: validated.walletId,
        chain: validated.chain,
        address: validated.normalizedAddress,
        status: 'failed',
        retryable,
        errorCode: classified.code,
        errorMessage: classified.message,
      };
    }

    const linkedAt = this.nowSeconds();
    await this.store.save({
      tenantId: request.tenantId,
      accountId: request.accountId,
      chain: validated.chain,
      address: validated.normalizedAddress,
      label: validated.label,
      linkedAt,
    });
    this.events.emit('wallet_linking.wallet_linked', {
      tenantId: request.tenantId,
      accountId: request.accountId,
      walletId: validated.walletId,
      chain: validated.chain,
      correlationId: request.correlationId,
    });
    return {
      walletId: validated.walletId,
      chain: validated.chain,
      address: validated.normalizedAddress,
      status: 'linked',
      retryable: false,
      linkedAt,
    };
  }
}
