/**
 * Batch payout payment preview with hash-chained audit trail (#1741).
 *
 * Computes deterministic gross, fee, and net payout totals along with a
 * canonical SHA-256 preview digest and an append-only hash-chained audit log.
 */

export const PAYMENT_PREVIEW_MANIFEST_VERSION = 1 as const;
export const PAYMENT_PREVIEW_GENESIS_HASH = '0'.repeat(64);
export const MAX_PAYMENT_PREVIEW_ITEMS = 500;

export interface PaymentPreviewLineInput {
  itemId: string;
  recipientId: string;
  grossAmountMinor: number;
  feeMinor: number;
}

export interface PaymentPreviewLineItem extends PaymentPreviewLineInput {
  netAmountMinor: number;
}

export type PaymentPreviewAuditAction =
  | 'preview_created'
  | 'preview_approved'
  | 'preview_executed'
  | 'preview_cancelled';

export interface PaymentPreviewAuditEntry {
  seq: number;
  action: PaymentPreviewAuditAction;
  actor: string;
  timestamp: number;
  previewDigest: string;
  prevHash: string;
  entryHash: string;
}

export interface PaymentPreviewManifest {
  manifestVersion: typeof PAYMENT_PREVIEW_MANIFEST_VERSION;
  previewId: string;
  batchId: string;
  currency: string;
  createdAt: number;
  expiresAt: number;
  items: PaymentPreviewLineItem[];
  totals: {
    itemCount: number;
    grossAmountMinor: number;
    feeMinor: number;
    netAmountMinor: number;
  };
  previewDigest: string;
  auditTrail: PaymentPreviewAuditEntry[];
}

export interface BuildPaymentPreviewInput {
  previewId: string;
  batchId: string;
  currency: string;
  actor: string;
  createdAt: number;
  expiresAt: number;
  items: readonly PaymentPreviewLineInput[];
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

async function sha256Hex(payload: string): Promise<string> {
  const encoded = new TextEncoder().encode(payload);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function computePreviewDigest(
  manifest: Pick<
    PaymentPreviewManifest,
    'manifestVersion' | 'previewId' | 'batchId' | 'currency' | 'createdAt' | 'expiresAt' | 'items' | 'totals'
  >,
): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      manifestVersion: manifest.manifestVersion,
      previewId: manifest.previewId,
      batchId: manifest.batchId,
      currency: manifest.currency,
      createdAt: manifest.createdAt,
      expiresAt: manifest.expiresAt,
      items: manifest.items,
      totals: manifest.totals,
    }),
  );
}

async function computeAuditEntryHash(
  entry: Omit<PaymentPreviewAuditEntry, 'entryHash'>,
): Promise<string> {
  return sha256Hex(
    JSON.stringify({
      seq: entry.seq,
      action: entry.action,
      actor: entry.actor,
      timestamp: entry.timestamp,
      previewDigest: entry.previewDigest,
      prevHash: entry.prevHash,
    }),
  );
}

export async function appendPaymentPreviewAudit(
  manifest: PaymentPreviewManifest,
  input: { action: PaymentPreviewAuditAction; actor: string; timestamp: number },
): Promise<PaymentPreviewManifest> {
  if (!input.actor || !ID_RE.test(input.actor)) {
    throw new Error('actor must be a valid identifier');
  }
  const prev = manifest.auditTrail[manifest.auditTrail.length - 1];
  const seq = prev ? prev.seq + 1 : 1;
  const prevHash = prev ? prev.entryHash : PAYMENT_PREVIEW_GENESIS_HASH;
  const base: Omit<PaymentPreviewAuditEntry, 'entryHash'> = {
    seq,
    action: input.action,
    actor: input.actor,
    timestamp: input.timestamp,
    previewDigest: manifest.previewDigest,
    prevHash,
  };
  const entryHash = await computeAuditEntryHash(base);
  return {
    ...manifest,
    auditTrail: [...manifest.auditTrail, { ...base, entryHash }],
  };
}

export async function buildPaymentPreviewManifest(
  input: BuildPaymentPreviewInput,
): Promise<PaymentPreviewManifest> {
  if (!ID_RE.test(input.previewId)) throw new Error('previewId must be a valid identifier');
  if (!ID_RE.test(input.batchId)) throw new Error('batchId must be a valid identifier');
  if (!ID_RE.test(input.actor)) throw new Error('actor must be a valid identifier');
  if (typeof input.currency !== 'string' || input.currency.trim().length !== 3) {
    throw new Error('currency must be a 3-letter ISO code');
  }
  if (!Number.isInteger(input.createdAt) || !Number.isInteger(input.expiresAt) || input.expiresAt <= input.createdAt) {
    throw new Error('expiresAt must be an integer greater than createdAt');
  }
  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > MAX_PAYMENT_PREVIEW_ITEMS) {
    throw new Error(`items must contain between 1 and ${MAX_PAYMENT_PREVIEW_ITEMS} entries`);
  }

  const seenIds = new Set<string>();
  const normalizedItems: PaymentPreviewLineItem[] = [];
  let grossAmountMinor = 0;
  let feeMinor = 0;
  let netAmountMinor = 0;

  for (const item of input.items) {
    if (!ID_RE.test(item.itemId) || seenIds.has(item.itemId)) {
      throw new Error(`Duplicate or invalid itemId: ${item.itemId}`);
    }
    seenIds.add(item.itemId);
    if (!ID_RE.test(item.recipientId)) {
      throw new Error(`Invalid recipientId for item ${item.itemId}`);
    }
    if (!Number.isInteger(item.grossAmountMinor) || item.grossAmountMinor <= 0) {
      throw new Error(`grossAmountMinor must be a positive integer for ${item.itemId}`);
    }
    if (!Number.isInteger(item.feeMinor) || item.feeMinor < 0 || item.feeMinor > item.grossAmountMinor) {
      throw new Error(`feeMinor must be between 0 and grossAmountMinor for ${item.itemId}`);
    }

    const net = item.grossAmountMinor - item.feeMinor;
    grossAmountMinor += item.grossAmountMinor;
    feeMinor += item.feeMinor;
    netAmountMinor += net;

    normalizedItems.push({
      itemId: item.itemId,
      recipientId: item.recipientId,
      grossAmountMinor: item.grossAmountMinor,
      feeMinor: item.feeMinor,
      netAmountMinor: net,
    });
  }

  normalizedItems.sort((a, b) => a.itemId.localeCompare(b.itemId));

  const totals = {
    itemCount: normalizedItems.length,
    grossAmountMinor,
    feeMinor,
    netAmountMinor,
  };

  const base = {
    manifestVersion: PAYMENT_PREVIEW_MANIFEST_VERSION,
    previewId: input.previewId,
    batchId: input.batchId,
    currency: input.currency.toUpperCase(),
    createdAt: input.createdAt,
    expiresAt: input.expiresAt,
    items: normalizedItems,
    totals,
  };

  const previewDigest = await computePreviewDigest(base);
  const manifest: PaymentPreviewManifest = {
    ...base,
    previewDigest,
    auditTrail: [],
  };

  return appendPaymentPreviewAudit(manifest, {
    action: 'preview_created',
    actor: input.actor,
    timestamp: input.createdAt,
  });
}

export async function verifyPaymentPreviewManifest(
  manifest: PaymentPreviewManifest,
): Promise<{ valid: true } | { valid: false; reason: string }> {
  const expectedDigest = await computePreviewDigest({
    manifestVersion: manifest.manifestVersion,
    previewId: manifest.previewId,
    batchId: manifest.batchId,
    currency: manifest.currency,
    createdAt: manifest.createdAt,
    expiresAt: manifest.expiresAt,
    items: manifest.items,
    totals: manifest.totals,
  });

  if (expectedDigest !== manifest.previewDigest) {
    return { valid: false, reason: 'Preview digest mismatch' };
  }

  if (manifest.auditTrail.length === 0) {
    return { valid: false, reason: 'Audit trail is empty' };
  }

  let expectedPrev = PAYMENT_PREVIEW_GENESIS_HASH;
  for (let i = 0; i < manifest.auditTrail.length; i += 1) {
    const entry = manifest.auditTrail[i];
    if (entry.seq !== i + 1) {
      return { valid: false, reason: `Unexpected audit seq ${entry.seq}` };
    }
    if (entry.prevHash !== expectedPrev) {
      return { valid: false, reason: `Broken audit chain at seq ${entry.seq}` };
    }
    if (entry.previewDigest !== manifest.previewDigest) {
      return { valid: false, reason: `Audit digest mismatch at seq ${entry.seq}` };
    }
    const expectedHash = await computeAuditEntryHash({
      seq: entry.seq,
      action: entry.action,
      actor: entry.actor,
      timestamp: entry.timestamp,
      previewDigest: entry.previewDigest,
      prevHash: entry.prevHash,
    });
    if (entry.entryHash !== expectedHash) {
      return { valid: false, reason: `Audit entry hash mismatch at seq ${entry.seq}` };
    }
    expectedPrev = entry.entryHash;
  }

  return { valid: true };
}
