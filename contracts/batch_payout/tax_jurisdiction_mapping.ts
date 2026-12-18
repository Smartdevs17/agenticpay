/**
 * Enforce the signed tax jurisdiction mapping on a batch payout (#1834).
 *
 * A batch is planned only against a mapping whose HMAC signature verifies with
 * a key in the current key ring (see
 * `contracts/receipt_chain/tax_jurisdiction_mapping/RUNBOOK.md` for rotation).
 * Every item must name a jurisdiction the mapping covers, and when the KYC
 * record resolved a jurisdiction it must agree with what the payee declared.
 * Any violation refuses the whole batch: a partial batch with the wrong
 * withholding is worse than a delayed one. Accepted items get a chained tax
 * receipt each.
 */
import {
  TaxMappingError,
  appendTaxReceipt,
  resolveTaxRule,
  verifyTaxMapping,
  type TaxMappingKeyRing,
  type TaxReceipt,
  type VerifyTaxMappingOptions,
} from '../receipt_chain/tax_jurisdiction_mapping/index';

export const MAX_TAX_BATCH_ITEMS = 500;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,37})$/;

export interface TaxPayoutItem {
  itemId: string;
  recipient: string;
  /** Gross amount in minor units. */
  amountMinor: bigint | string;
  /** Jurisdiction the payee declared. */
  declaredJurisdiction: string;
  /** Jurisdiction resolved from KYC / tax forms, when known. */
  resolvedJurisdiction?: string;
}

export interface TaxedPayoutItem {
  itemId: string;
  recipient: string;
  grossMinor: bigint;
  withheldMinor: bigint;
  netMinor: bigint;
  jurisdiction: string;
  reportingForm: string;
  receipt: TaxReceipt;
}

export type TaxEnforcementViolationCode =
  | 'INVALID_ITEM'
  | 'DUPLICATE_ITEM'
  | 'UNMAPPED_JURISDICTION'
  | 'JURISDICTION_MISMATCH';

export interface TaxEnforcementViolation {
  itemId: string;
  code: TaxEnforcementViolationCode;
  message: string;
}

export class TaxEnforcementError extends Error {
  readonly code: 'BATCH_REFUSED' | 'MAPPING_REJECTED';
  readonly violations: TaxEnforcementViolation[];

  constructor(code: 'BATCH_REFUSED' | 'MAPPING_REJECTED', message: string, violations: TaxEnforcementViolation[] = [], cause?: TaxMappingError) {
    super(message, cause ? { cause } : undefined);
    this.name = 'TaxEnforcementError';
    this.code = code;
    this.violations = violations;
  }
}

export type TaxEnforcementEvent =
  | { type: 'tax_mapping.verified'; version: number; kid: string }
  | { type: 'tax_mapping.retiring_key'; version: number; kid: string; activeKid: string }
  | { type: 'tax_mapping.rejected'; code: string }
  | { type: 'tax_batch.refused'; payoutId: string; violations: TaxEnforcementViolation[] }
  | { type: 'tax_batch.withheld'; payoutId: string; items: number; grossMinor: string; withheldMinor: string; head: string };

export interface TaxEnforcementMetrics {
  batchesAccepted: number;
  batchesRefused: number;
  mappingsRejected: number;
  retiringKeyUses: number;
  violations: Partial<Record<TaxEnforcementViolationCode, number>>;
}

export function createTaxEnforcementMetrics(): TaxEnforcementMetrics {
  return { batchesAccepted: 0, batchesRefused: 0, mappingsRejected: 0, retiringKeyUses: 0, violations: {} };
}

export interface EnforceTaxJurisdictionsInput {
  payoutId: string;
  signedMapping: unknown;
  keyRing: TaxMappingKeyRing;
  items: readonly TaxPayoutItem[];
  /** Last receipt already persisted, to continue the chain. */
  previousReceipt: TaxReceipt | null;
  nowSeconds: number;
  minMappingVersion?: number;
  revokedKids?: VerifyTaxMappingOptions['revokedKids'];
  metrics?: TaxEnforcementMetrics;
  onEvent?: (event: TaxEnforcementEvent) => void;
}

export interface TaxEnforcementResult {
  mappingVersion: number;
  kid: string;
  items: TaxedPayoutItem[];
  receipts: TaxReceipt[];
  totals: { grossMinor: bigint; withheldMinor: bigint; netMinor: bigint };
}

/** floor(gross * bps / 10000): never over-withholds a fraction of a minor unit. */
export function withholdingFor(grossMinor: bigint, withholdingBps: number): bigint {
  return (grossMinor * BigInt(withholdingBps)) / 10_000n;
}

export async function enforceTaxJurisdictions(input: EnforceTaxJurisdictionsInput): Promise<TaxEnforcementResult> {
  const { metrics, onEvent } = input;
  if (typeof input.payoutId !== 'string' || !ID.test(input.payoutId)) {
    throw new TaxEnforcementError('BATCH_REFUSED', 'payoutId is invalid');
  }

  let verified;
  try {
    verified = await verifyTaxMapping(input.signedMapping, input.keyRing, {
      nowSeconds: input.nowSeconds,
      minVersion: input.minMappingVersion,
      revokedKids: input.revokedKids,
    });
  } catch (error) {
    if (!(error instanceof TaxMappingError)) throw error;
    if (metrics) metrics.mappingsRejected += 1;
    onEvent?.({ type: 'tax_mapping.rejected', code: error.code });
    throw new TaxEnforcementError('MAPPING_REJECTED', `tax mapping rejected: ${error.message}`, [], error);
  }
  onEvent?.({ type: 'tax_mapping.verified', version: verified.mapping.version, kid: verified.kid });
  if (verified.signedWithRetiringKey) {
    if (metrics) metrics.retiringKeyUses += 1;
    onEvent?.({ type: 'tax_mapping.retiring_key', version: verified.mapping.version, kid: verified.kid, activeKid: input.keyRing.activeKid });
  }

  const violations: TaxEnforcementViolation[] = [];
  const planned: Array<Omit<TaxedPayoutItem, 'receipt'>> = [];
  const seen = new Set<string>();
  if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > MAX_TAX_BATCH_ITEMS) {
    throw new TaxEnforcementError('BATCH_REFUSED', `batch must contain 1..${MAX_TAX_BATCH_ITEMS} items`);
  }

  for (const item of input.items) {
    const itemId = typeof item?.itemId === 'string' ? item.itemId : '<invalid>';
    const gross = parseAmount(item?.amountMinor);
    if (!ID.test(itemId) || typeof item.recipient !== 'string' || !ID.test(item.recipient) || gross === undefined || gross === 0n) {
      violations.push({ itemId, code: 'INVALID_ITEM', message: 'item id, recipient or amount is invalid' });
      continue;
    }
    if (seen.has(itemId)) {
      violations.push({ itemId, code: 'DUPLICATE_ITEM', message: 'item appears twice in the batch' });
      continue;
    }
    seen.add(itemId);

    const declared = typeof item.declaredJurisdiction === 'string' ? item.declaredJurisdiction.toUpperCase() : '';
    const resolved = typeof item.resolvedJurisdiction === 'string' ? item.resolvedJurisdiction.toUpperCase() : undefined;
    // Subdivisions must agree on country; a declared country may be refined by KYC (US vs US-CA).
    if (resolved !== undefined && resolved !== declared && resolved.slice(0, 2) !== declared) {
      violations.push({ itemId, code: 'JURISDICTION_MISMATCH', message: `declared ${declared} but KYC resolved ${resolved}` });
      continue;
    }
    const effective = resolved ?? declared;
    const rule = resolveTaxRule(verified, effective);
    if (!rule) {
      violations.push({ itemId, code: 'UNMAPPED_JURISDICTION', message: `no rule for ${effective || '<missing>'} in mapping v${verified.mapping.version}` });
      continue;
    }
    const withheld = withholdingFor(gross, rule.withholdingBps);
    planned.push({
      itemId,
      recipient: item.recipient,
      grossMinor: gross,
      withheldMinor: withheld,
      netMinor: gross - withheld,
      jurisdiction: rule.jurisdiction,
      reportingForm: rule.reportingForm,
    });
  }

  if (violations.length > 0) {
    if (metrics) {
      metrics.batchesRefused += 1;
      for (const violation of violations) metrics.violations[violation.code] = (metrics.violations[violation.code] ?? 0) + 1;
    }
    onEvent?.({ type: 'tax_batch.refused', payoutId: input.payoutId, violations });
    throw new TaxEnforcementError('BATCH_REFUSED', `batch ${input.payoutId} refused: ${violations.length} item(s) violate the tax mapping`, violations);
  }

  const receipts: TaxReceipt[] = [];
  const items: TaxedPayoutItem[] = [];
  let previous = input.previousReceipt;
  for (const item of planned) {
    const receipt = await appendTaxReceipt(previous, {
      payoutId: input.payoutId,
      itemId: item.itemId,
      jurisdiction: item.jurisdiction,
      mappingVersion: verified.mapping.version,
      kid: verified.kid,
      grossMinor: item.grossMinor.toString(),
      withheldMinor: item.withheldMinor.toString(),
      reportingForm: item.reportingForm,
      issuedAt: input.nowSeconds,
    });
    receipts.push(receipt);
    items.push({ ...item, receipt });
    previous = receipt;
  }

  const totals = items.reduce(
    (sum, item) => ({
      grossMinor: sum.grossMinor + item.grossMinor,
      withheldMinor: sum.withheldMinor + item.withheldMinor,
      netMinor: sum.netMinor + item.netMinor,
    }),
    { grossMinor: 0n, withheldMinor: 0n, netMinor: 0n },
  );
  if (metrics) metrics.batchesAccepted += 1;
  onEvent?.({
    type: 'tax_batch.withheld',
    payoutId: input.payoutId,
    items: items.length,
    grossMinor: totals.grossMinor.toString(),
    withheldMinor: totals.withheldMinor.toString(),
    head: receipts[receipts.length - 1].digest,
  });
  return { mappingVersion: verified.mapping.version, kid: verified.kid, items, receipts, totals };
}

function parseAmount(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') return value >= 0n ? value : undefined;
  if (typeof value === 'string' && AMOUNT.test(value)) return BigInt(value);
  return undefined;
}
