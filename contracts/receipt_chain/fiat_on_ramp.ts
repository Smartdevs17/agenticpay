/**
 * Immutable SHA-256 receipt-chain primitives for high-volume fiat on-ramp
 * settlements (Issue #1720).
 *
 * Compatible with Cloudflare Workers and Node.js 20+ via Web Crypto API.
 */

export const FIAT_ON_RAMP_GENESIS_DIGEST = '0'.repeat(64);

export type FiatOnRampRail =
  | 'sepa_instant'
  | 'ach_same_day'
  | 'fednow'
  | 'fps'
  | 'wire'
  | 'card';

export type FiatOnRampTier =
  | 'standard'
  | 'growth'
  | 'enterprise'
  | 'high_volume';

export type FiatOnRampReceiptStatus =
  | 'quoted'
  | 'settled'
  | 'failed'
  | 'refunded';

export interface FiatOnRampReceiptInput {
  readonly receiptId: string;
  readonly tenantId: string;
  readonly orderId: string;
  readonly provider: string;
  readonly rail: FiatOnRampRail;
  readonly tenantTier: FiatOnRampTier;
  /** ISO 4217 3-letter uppercase fiat currency code (e.g. "USD", "EUR", "GBP"). */
  readonly fiatCurrency: string;
  /** Gross fiat amount in minor currency units (e.g. cents). Must be a positive safe integer. */
  readonly fiatAmountMinor: number;
  /** Total fee deducted in minor currency units. Must be a non-negative safe integer < fiatAmountMinor. */
  readonly feeMinor: number;
  /** Target digital asset code (e.g. "USDC", "EURC", "XLM"). */
  readonly assetCode: string;
  /** Non-negative integer string representing asset amount in smallest base units. */
  readonly assetAmountUnits: string;
  /** FX conversion rate scaled by 1_000_000 (1_000_000 = 1.000000). */
  readonly fxRateMicros: number;
  /** Destination settlement address or wallet identifier. */
  readonly destinationAddress: string;
  readonly status: FiatOnRampReceiptStatus;
  /** SHA-256 hex digest of the preceding receipt in the tenant chain (or FIAT_ON_RAMP_GENESIS_DIGEST). */
  readonly prevDigest: string;
  /** Epoch timestamp (positive safe integer). */
  readonly issuedAt: number;
  readonly issuer: string;
}

export interface FiatOnRampReceipt extends FiatOnRampReceiptInput {
  readonly version: 1;
  readonly digest: string;
}

export interface FiatOnRampChainVerificationResult {
  readonly valid: boolean;
  readonly checkedCount: number;
  readonly headDigest: string;
  readonly failedIndex?: number;
  readonly reason?: string;
}

const RAILS: readonly FiatOnRampRail[] = [
  'sepa_instant',
  'ach_same_day',
  'fednow',
  'fps',
  'wire',
  'card',
];

const TIERS: readonly FiatOnRampTier[] = [
  'standard',
  'growth',
  'enterprise',
  'high_volume',
];

const STATUSES: readonly FiatOnRampReceiptStatus[] = [
  'quoted',
  'settled',
  'failed',
  'refunded',
];

const HEX_64_RE = /^[0-9a-f]{64}$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const ASSET_CODE_RE = /^[A-Z0-9_-]{1,16}$/;
const UINT_STRING_RE = /^[0-9]{1,36}$/;

export class FiatOnRampReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FiatOnRampReceiptError';
  }
}

function isNonEmptyBoundedString(value: unknown, maxLen: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLen;
}

function validateInput(input: FiatOnRampReceiptInput): void {
  if (!input || typeof input !== 'object') {
    throw new FiatOnRampReceiptError('Invalid fiat on-ramp receipt input');
  }
  if (
    !isNonEmptyBoundedString(input.receiptId, 128) ||
    !isNonEmptyBoundedString(input.tenantId, 128) ||
    !isNonEmptyBoundedString(input.orderId, 128) ||
    !isNonEmptyBoundedString(input.provider, 64) ||
    !isNonEmptyBoundedString(input.destinationAddress, 128) ||
    !isNonEmptyBoundedString(input.issuer, 128)
  ) {
    throw new FiatOnRampReceiptError('Invalid string identifier in fiat on-ramp receipt input');
  }
  if (!RAILS.includes(input.rail)) {
    throw new FiatOnRampReceiptError(`Unsupported fiat on-ramp rail: ${String(input.rail)}`);
  }
  if (!TIERS.includes(input.tenantTier)) {
    throw new FiatOnRampReceiptError(`Unsupported tenant tier: ${String(input.tenantTier)}`);
  }
  if (!STATUSES.includes(input.status)) {
    throw new FiatOnRampReceiptError(`Unsupported receipt status: ${String(input.status)}`);
  }
  if (typeof input.fiatCurrency !== 'string' || !ISO_CURRENCY_RE.test(input.fiatCurrency)) {
    throw new FiatOnRampReceiptError('fiatCurrency must be a 3-letter uppercase ISO 4217 code');
  }
  if (typeof input.assetCode !== 'string' || !ASSET_CODE_RE.test(input.assetCode)) {
    throw new FiatOnRampReceiptError('assetCode must be 1-16 uppercase alphanumeric characters');
  }
  if (!Number.isSafeInteger(input.fiatAmountMinor) || input.fiatAmountMinor <= 0) {
    throw new FiatOnRampReceiptError('fiatAmountMinor must be a positive safe integer');
  }
  if (
    !Number.isSafeInteger(input.feeMinor) ||
    input.feeMinor < 0 ||
    input.feeMinor >= input.fiatAmountMinor
  ) {
    throw new FiatOnRampReceiptError('feeMinor must be a non-negative integer less than fiatAmountMinor');
  }
  if (typeof input.assetAmountUnits !== 'string' || !UINT_STRING_RE.test(input.assetAmountUnits)) {
    throw new FiatOnRampReceiptError('assetAmountUnits must be a non-negative integer string');
  }
  if (!Number.isSafeInteger(input.fxRateMicros) || input.fxRateMicros <= 0) {
    throw new FiatOnRampReceiptError('fxRateMicros must be a positive safe integer');
  }
  if (typeof input.prevDigest !== 'string' || !HEX_64_RE.test(input.prevDigest)) {
    throw new FiatOnRampReceiptError('prevDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (!Number.isSafeInteger(input.issuedAt) || input.issuedAt <= 0) {
    throw new FiatOnRampReceiptError('issuedAt must be a positive safe integer');
  }
}

function canonicalPayload(input: FiatOnRampReceiptInput): string {
  return JSON.stringify({
    version: 1,
    receiptId: input.receiptId,
    tenantId: input.tenantId,
    orderId: input.orderId,
    provider: input.provider,
    rail: input.rail,
    tenantTier: input.tenantTier,
    fiatCurrency: input.fiatCurrency,
    fiatAmountMinor: input.fiatAmountMinor,
    feeMinor: input.feeMinor,
    assetCode: input.assetCode,
    assetAmountUnits: input.assetAmountUnits,
    fxRateMicros: input.fxRateMicros,
    destinationAddress: input.destinationAddress,
    status: input.status,
    prevDigest: input.prevDigest,
    issuedAt: input.issuedAt,
    issuer: input.issuer,
  });
}

async function defaultSha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

export async function createFiatOnRampReceipt(
  input: FiatOnRampReceiptInput,
  digest: (data: Uint8Array) => Promise<Uint8Array> = defaultSha256,
): Promise<FiatOnRampReceipt> {
  validateInput(input);
  const hash = await digest(new TextEncoder().encode(canonicalPayload(input)));
  if (hash.byteLength !== 32) {
    throw new FiatOnRampReceiptError('Receipt digest must be SHA-256 (32 bytes)');
  }
  const digestHex = Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return { version: 1, ...input, digest: digestHex };
}

export async function verifyFiatOnRampReceipt(
  receipt: unknown,
  digest?: (data: Uint8Array) => Promise<Uint8Array>,
): Promise<boolean> {
  if (
    typeof receipt !== 'object' ||
    receipt === null ||
    Array.isArray(receipt) ||
    !('version' in receipt) ||
    receipt.version !== 1 ||
    !('digest' in receipt) ||
    typeof receipt.digest !== 'string' ||
    !HEX_64_RE.test(receipt.digest)
  ) {
    return false;
  }
  const { digest: expected, version: _version, ...input } = receipt as FiatOnRampReceipt;
  try {
    const recreated = await createFiatOnRampReceipt(input, digest);
    return recreated.digest === expected;
  } catch {
    return false;
  }
}

export async function verifyFiatOnRampReceiptChain(
  receipts: readonly FiatOnRampReceipt[],
  digest?: (data: Uint8Array) => Promise<Uint8Array>,
): Promise<FiatOnRampChainVerificationResult> {
  let expectedPrev = FIAT_ON_RAMP_GENESIS_DIGEST;
  for (let i = 0; i < receipts.length; i += 1) {
    const entry = receipts[i];
    if (!entry || entry.prevDigest !== expectedPrev) {
      return {
        valid: false,
        checkedCount: i,
        headDigest: expectedPrev,
        failedIndex: i,
        reason: `Broken prevDigest linkage at index ${i}`,
      };
    }
    const ok = await verifyFiatOnRampReceipt(entry, digest);
    if (!ok) {
      return {
        valid: false,
        checkedCount: i,
        headDigest: expectedPrev,
        failedIndex: i,
        reason: `Digest verification failed at index ${i}`,
      };
    }
    expectedPrev = entry.digest;
  }
  return {
    valid: true,
    checkedCount: receipts.length,
    headDigest: expectedPrev,
  };
}
