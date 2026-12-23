/**
 * Signed payment preview service with audit trail (#1741).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  appendPaymentPreviewAudit,
  buildPaymentPreviewManifest,
  verifyPaymentPreviewManifest,
  type BuildPaymentPreviewInput,
  type PaymentPreviewAuditAction,
  type PaymentPreviewManifest,
} from '../../../contracts/batch_payout/payment_preview/index.js';

export const MIN_PAYMENT_PREVIEW_SECRET_LENGTH = 32;

export interface SignedPaymentPreview {
  manifest: PaymentPreviewManifest;
  signature: string;
}

export interface PaymentPreviewStore {
  load(previewId: string): Promise<SignedPaymentPreview | null>;
  save(preview: SignedPaymentPreview): Promise<void>;
}

export class InMemoryPaymentPreviewStore implements PaymentPreviewStore {
  private readonly store = new Map<string, SignedPaymentPreview>();

  async load(previewId: string): Promise<SignedPaymentPreview | null> {
    const entry = this.store.get(previewId);
    if (!entry) return null;
    return {
      signature: entry.signature,
      manifest: {
        ...entry.manifest,
        items: entry.manifest.items.map((i) => ({ ...i })),
        totals: { ...entry.manifest.totals },
        auditTrail: entry.manifest.auditTrail.map((a) => ({ ...a })),
      },
    };
  }

  async save(preview: SignedPaymentPreview): Promise<void> {
    this.store.set(preview.manifest.previewId, {
      signature: preview.signature,
      manifest: {
        ...preview.manifest,
        items: preview.manifest.items.map((i) => ({ ...i })),
        totals: { ...preview.manifest.totals },
        auditTrail: preview.manifest.auditTrail.map((a) => ({ ...a })),
      },
    });
  }
}

export interface PaymentPreviewEvent {
  type:
    | 'payment_preview.created'
    | 'payment_preview.audit_appended'
    | 'payment_preview.verified'
    | 'payment_preview.verification_failed';
  previewId: string;
  batchId: string;
  reason?: string;
}

export type PaymentPreviewEventSink = (event: PaymentPreviewEvent) => void;

export interface PaymentPreviewServiceOptions {
  signingSecret: string;
  store?: PaymentPreviewStore;
  now?: () => number;
  onEvent?: PaymentPreviewEventSink;
}

function emit(sink: PaymentPreviewEventSink | undefined, event: PaymentPreviewEvent): void {
  try {
    sink?.(event);
  } catch {
    // Observability must not affect preview operations.
  }
}

function signManifest(manifest: PaymentPreviewManifest, secret: string): string {
  const headHash = manifest.auditTrail[manifest.auditTrail.length - 1]?.entryHash ?? '';
  return createHmac('sha256', secret)
    .update(`${manifest.manifestVersion}.${manifest.previewId}.${manifest.previewDigest}.${manifest.expiresAt}.${headHash}`)
    .digest('hex');
}

export class PaymentPreviewService {
  private readonly secret: string;
  private readonly store: PaymentPreviewStore;
  private readonly now: () => number;
  private readonly onEvent?: PaymentPreviewEventSink;

  constructor(options: PaymentPreviewServiceOptions) {
    if (options.signingSecret.length < MIN_PAYMENT_PREVIEW_SECRET_LENGTH) {
      throw new Error(`signingSecret must be at least ${MIN_PAYMENT_PREVIEW_SECRET_LENGTH} chars`);
    }
    this.secret = options.signingSecret;
    this.store = options.store ?? new InMemoryPaymentPreviewStore();
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.onEvent = options.onEvent;
  }

  async createPreview(input: BuildPaymentPreviewInput): Promise<SignedPaymentPreview> {
    const manifest = await buildPaymentPreviewManifest(input);
    const signed: SignedPaymentPreview = {
      manifest,
      signature: signManifest(manifest, this.secret),
    };
    await this.store.save(signed);
    emit(this.onEvent, {
      type: 'payment_preview.created',
      previewId: manifest.previewId,
      batchId: manifest.batchId,
    });
    return signed;
  }

  async appendAudit(
    previewId: string,
    input: { action: PaymentPreviewAuditAction; actor: string },
  ): Promise<SignedPaymentPreview> {
    const existing = await this.store.load(previewId);
    if (!existing) {
      throw new Error(`Payment preview ${previewId} not found`);
    }
    const verified = await this.verifyPreview(existing);
    if (!verified.ok) {
      throw new Error(`Cannot append audit to invalid preview: ${verified.reason}`);
    }
    const updatedManifest = await appendPaymentPreviewAudit(existing.manifest, {
      action: input.action,
      actor: input.actor,
      timestamp: this.now(),
    });
    const signed: SignedPaymentPreview = {
      manifest: updatedManifest,
      signature: signManifest(updatedManifest, this.secret),
    };
    await this.store.save(signed);
    emit(this.onEvent, {
      type: 'payment_preview.audit_appended',
      previewId: updatedManifest.previewId,
      batchId: updatedManifest.batchId,
    });
    return signed;
  }

  async verifyPreview(
    signed: SignedPaymentPreview,
  ): Promise<
    | { ok: true }
    | { ok: false; code: 'INVALID_SIGNATURE' | 'PREVIEW_EXPIRED' | 'TAMPERED_MANIFEST'; reason: string }
  > {
    const expectedSig = signManifest(signed.manifest, this.secret);
    const expectedBuf = Buffer.from(expectedSig, 'hex');
    const providedBuf = Buffer.from(signed.signature, 'hex');
    if (
      expectedBuf.length !== providedBuf.length ||
      !timingSafeEqual(expectedBuf, providedBuf)
    ) {
      emit(this.onEvent, {
        type: 'payment_preview.verification_failed',
        previewId: signed.manifest.previewId,
        batchId: signed.manifest.batchId,
        reason: 'INVALID_SIGNATURE',
      });
      return { ok: false, code: 'INVALID_SIGNATURE', reason: 'Invalid preview signature' };
    }

    if (this.now() > signed.manifest.expiresAt) {
      emit(this.onEvent, {
        type: 'payment_preview.verification_failed',
        previewId: signed.manifest.previewId,
        batchId: signed.manifest.batchId,
        reason: 'PREVIEW_EXPIRED',
      });
      return { ok: false, code: 'PREVIEW_EXPIRED', reason: 'Payment preview has expired' };
    }

    const chainCheck = await verifyPaymentPreviewManifest(signed.manifest);
    if (!chainCheck.valid) {
      emit(this.onEvent, {
        type: 'payment_preview.verification_failed',
        previewId: signed.manifest.previewId,
        batchId: signed.manifest.batchId,
        reason: chainCheck.reason,
      });
      return { ok: false, code: 'TAMPERED_MANIFEST', reason: chainCheck.reason };
    }

    emit(this.onEvent, {
      type: 'payment_preview.verified',
      previewId: signed.manifest.previewId,
      batchId: signed.manifest.batchId,
    });
    return { ok: true };
  }
}
