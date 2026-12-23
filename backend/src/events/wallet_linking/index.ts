/**
 * Wallet linking service with partial-failure semantics and events (#1739).
 */
import {
  isRetryableWalletLinkError,
  summarizeWalletLinkBatch,
  validateWalletLinkBatchRequest,
  validateWalletLinkItem,
  type WalletChain,
  type WalletLinkBatchRequest,
  type WalletLinkBatchResult,
  type WalletLinkErrorCode,
  type WalletLinkItemResult,
  type WalletLinkRequestItem,
} from '../../../../packages/payment-types/wallet_linking.js';

export interface LinkedWalletRecord {
  walletId: string;
  accountId: string;
  chain: WalletChain;
  address: string;
  provider: string;
  label?: string;
  linkedAt: string;
}

export interface WalletLinkingStore {
  findByAddress(chain: WalletChain, address: string): Promise<LinkedWalletRecord | null>;
  save(record: LinkedWalletRecord): Promise<void>;
  listByAccount(accountId: string): Promise<LinkedWalletRecord[]>;
}

export class InMemoryWalletLinkingStore implements WalletLinkingStore {
  private readonly byKey = new Map<string, LinkedWalletRecord>();

  private key(chain: WalletChain, address: string): string {
    return `${chain}:${address.toLowerCase()}`;
  }

  async findByAddress(chain: WalletChain, address: string): Promise<LinkedWalletRecord | null> {
    const rec = this.byKey.get(this.key(chain, address));
    return rec ? { ...rec } : null;
  }

  async save(record: LinkedWalletRecord): Promise<void> {
    this.byKey.set(this.key(record.chain, record.address), { ...record });
  }

  async listByAccount(accountId: string): Promise<LinkedWalletRecord[]> {
    const out: LinkedWalletRecord[] = [];
    for (const rec of this.byKey.values()) {
      if (rec.accountId === accountId) {
        out.push({ ...rec });
      }
    }
    return out;
  }
}

export type WalletVerificationResult =
  | { ok: true }
  | { ok: false; code: WalletLinkErrorCode; message: string };

export interface WalletVerificationAdapter {
  verifyOwnership(accountId: string, item: WalletLinkRequestItem): Promise<WalletVerificationResult>;
}

export class DefaultWalletVerificationAdapter implements WalletVerificationAdapter {
  async verifyOwnership(_accountId: string, _item: WalletLinkRequestItem): Promise<WalletVerificationResult> {
    return { ok: true };
  }
}

export interface WalletLinkingEvent {
  type:
    | 'wallet_linking.batch_started'
    | 'wallet_linking.item_linked'
    | 'wallet_linking.item_already_linked'
    | 'wallet_linking.item_failed'
    | 'wallet_linking.batch_completed';
  accountId: string;
  idempotencyKey: string;
  walletId?: string;
  chain?: WalletChain;
  retryable?: boolean;
  errorCode?: WalletLinkErrorCode;
  outcome?: WalletLinkBatchResult['outcome'];
}

export type WalletLinkingEventSink = (event: WalletLinkingEvent) => void;

export interface WalletLinkingServiceOptions {
  store?: WalletLinkingStore;
  verifier?: WalletVerificationAdapter;
  now?: () => Date;
  onEvent?: WalletLinkingEventSink;
}

export class WalletLinkingValidationError extends Error {
  readonly code: WalletLinkErrorCode;

  constructor(code: WalletLinkErrorCode, message: string) {
    super(message);
    this.name = 'WalletLinkingValidationError';
    this.code = code;
  }
}

function emit(sink: WalletLinkingEventSink | undefined, event: WalletLinkingEvent): void {
  try {
    sink?.(event);
  } catch {
    // Observability must not affect linking outcomes.
  }
}

export class WalletLinkingService {
  private readonly store: WalletLinkingStore;
  private readonly verifier: WalletVerificationAdapter;
  private readonly now: () => Date;
  private readonly onEvent?: WalletLinkingEventSink;

  constructor(options: WalletLinkingServiceOptions = {}) {
    this.store = options.store ?? new InMemoryWalletLinkingStore();
    this.verifier = options.verifier ?? new DefaultWalletVerificationAdapter();
    this.now = options.now ?? (() => new Date());
    this.onEvent = options.onEvent;
  }

  async linkBatch(request: WalletLinkBatchRequest): Promise<WalletLinkBatchResult> {
    const batchCheck = validateWalletLinkBatchRequest(request);
    if (!batchCheck.ok) {
      throw new WalletLinkingValidationError(batchCheck.code, batchCheck.message);
    }

    emit(this.onEvent, {
      type: 'wallet_linking.batch_started',
      accountId: request.accountId,
      idempotencyKey: request.idempotencyKey,
    });

    const results: WalletLinkItemResult[] = [];

    for (const item of request.wallets) {
      const itemResult = await this.processItem(request.accountId, request.idempotencyKey, item);
      results.push(itemResult);
    }

    const summary = summarizeWalletLinkBatch(request.accountId, request.idempotencyKey, results);
    emit(this.onEvent, {
      type: 'wallet_linking.batch_completed',
      accountId: request.accountId,
      idempotencyKey: request.idempotencyKey,
      outcome: summary.outcome,
    });
    return summary;
  }

  private async processItem(
    accountId: string,
    idempotencyKey: string,
    item: WalletLinkRequestItem,
  ): Promise<WalletLinkItemResult> {
    const validation = validateWalletLinkItem(item);
    if (!validation.ok) {
      return this.failItem(accountId, idempotencyKey, item, validation.code, validation.message);
    }

    try {
      const existing = await this.store.findByAddress(item.chain, item.address);
      if (existing) {
        if (existing.accountId !== accountId) {
          return this.failItem(
            accountId,
            idempotencyKey,
            item,
            'WALLET_CONFLICT',
            `Wallet ${item.address} is already linked to another account`,
          );
        }
        emit(this.onEvent, {
          type: 'wallet_linking.item_already_linked',
          accountId,
          idempotencyKey,
          walletId: item.walletId,
          chain: item.chain,
        });
        return {
          walletId: item.walletId,
          chain: item.chain,
          address: item.address,
          status: 'already_linked',
          retryable: false,
          linkedAt: existing.linkedAt,
        };
      }

      const verified = await this.verifier.verifyOwnership(accountId, item);
      if (!verified.ok) {
        return this.failItem(accountId, idempotencyKey, item, verified.code, verified.message);
      }

      const linkedAt = this.now().toISOString();
      await this.store.save({
        walletId: item.walletId,
        accountId,
        chain: item.chain,
        address: item.address,
        provider: item.provider,
        label: item.label,
        linkedAt,
      });

      emit(this.onEvent, {
        type: 'wallet_linking.item_linked',
        accountId,
        idempotencyKey,
        walletId: item.walletId,
        chain: item.chain,
      });

      return {
        walletId: item.walletId,
        chain: item.chain,
        address: item.address,
        status: 'linked',
        retryable: false,
        linkedAt,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unexpected wallet linking failure';
      return this.failItem(accountId, idempotencyKey, item, 'INTERNAL_ERROR', message);
    }
  }

  private failItem(
    accountId: string,
    idempotencyKey: string,
    item: WalletLinkRequestItem,
    code: WalletLinkErrorCode,
    message: string,
  ): WalletLinkItemResult {
    const retryable = isRetryableWalletLinkError(code);
    emit(this.onEvent, {
      type: 'wallet_linking.item_failed',
      accountId,
      idempotencyKey,
      walletId: item?.walletId ?? 'unknown',
      chain: item?.chain,
      retryable,
      errorCode: code,
    });
    return {
      walletId: item?.walletId ?? 'unknown',
      chain: item?.chain ?? 'ethereum',
      address: item?.address ?? '',
      status: retryable ? 'failed_retryable' : 'failed_terminal',
      retryable,
      errorCode: code,
      errorMessage: message,
    };
  }
}
