/**
 * Tax jurisdiction mapping job with cryptographically signed audit trail (Issue #1704).
 *
 * Resolves deterministic tax jurisdictions, tax treatments (standard, B2B reverse charge,
 * zero-rated export, tax-exempt), and exact minor-unit tax amounts using integer basis-point
 * math. Every mapping decision is appended to an immutable SHA-256 hash-chained, HMAC-SHA256
 * signed audit trail verifiable via Web Crypto API (compatible with Cloudflare Workers and
 * Node.js 20+).
 */

export const TAX_AUDIT_GENESIS_HASH = '0'.repeat(64);
export const DEFAULT_RULE_VERSION = '2026.1';

export type TaxRegime = 'VAT' | 'GST' | 'SALES_TAX' | 'CONSUMPTION_TAX' | 'NONE';

export type TaxTreatment =
  | 'standard'
  | 'reverse_charge'
  | 'exempt'
  | 'zero_rated'
  | 'no_tax';

export type ProductTaxCategory =
  | 'digital_services'
  | 'saas'
  | 'physical_goods'
  | 'financial_services'
  | 'educational';

export interface TaxJurisdictionRule {
  /** Canonical code, e.g. "US-CA", "DE", "GB", "CA-ON", "JP". */
  readonly code: string;
  readonly country: string;
  readonly region?: string;
  readonly name: string;
  readonly regime: TaxRegime;
  /** Standard rate in basis points (100 bps = 1.00%, 2000 bps = 20.00%). */
  readonly standardRateBps: number;
  /** Optional category-specific rate overrides in basis points. */
  readonly categoryRateOverridesBps?: Readonly<Partial<Record<ProductTaxCategory, number>>>;
  /** Whether cross-border B2B transactions with a valid buyer tax ID qualify for reverse charge. */
  readonly supportsReverseCharge: boolean;
  /** Whether the jurisdiction is part of the EU VAT area. */
  readonly euMember?: boolean;
  readonly ruleVersion: string;
}

export interface TaxJurisdictionMappingInput {
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly transactionId: string;
  /** Net transaction amount in minor currency units (e.g., cents). Must be a non-negative safe integer. */
  readonly amountMinor: number;
  /** ISO 4217 currency code (e.g. "USD", "EUR", "GBP"). */
  readonly currency: string;
  /** ISO 3166-1 alpha-2 seller country code (e.g. "US", "DE"). */
  readonly sellerCountry: string;
  /** ISO 3166-1 alpha-2 buyer billing country code. */
  readonly billingCountry: string;
  /** Optional sub-national region/state/province code (e.g. "CA", "NY", "ON"). */
  readonly billingRegion?: string;
  /** Optional IP geolocation country for evidence conflict detection. */
  readonly ipCountry?: string;
  /** Optional payment instrument (card BIN / bank) country for evidence conflict detection. */
  readonly paymentMethodCountry?: string;
  /** Optional buyer VAT/GST/Tax ID (enables B2B reverse charge when applicable). */
  readonly buyerTaxId?: string;
  /** Explicit tax-exempt certificate identifier if buyer is tax-exempt. */
  readonly taxExemptCertificateId?: string;
  readonly productCategory?: ProductTaxCategory;
  readonly correlationId?: string;
}

export interface TaxLocationEvidence {
  readonly resolvedFrom: 'billing_address' | 'payment_method' | 'ip_geolocation';
  readonly billingCountry: string;
  readonly billingRegion?: string;
  readonly ipCountry?: string;
  readonly paymentMethodCountry?: string;
  readonly locationConflict: boolean;
}

export interface TaxJurisdictionDecision {
  readonly transactionId: string;
  readonly tenantId: string;
  readonly jurisdictionCode: string;
  readonly jurisdictionName: string;
  readonly country: string;
  readonly region?: string;
  readonly regime: TaxRegime;
  readonly taxTreatment: TaxTreatment;
  readonly productCategory: ProductTaxCategory;
  readonly currency: string;
  readonly effectiveRateBps: number;
  readonly netAmountMinor: number;
  readonly taxAmountMinor: number;
  readonly grossAmountMinor: number;
  readonly ruleVersion: string;
  readonly evidence: TaxLocationEvidence;
  readonly reason: string;
}

export type TaxAuditAction =
  | 'mapping.resolved'
  | 'mapping.rejected'
  | 'rule.registered';

export interface SignedTaxAuditEntry {
  readonly seq: number;
  readonly entryId: string;
  readonly timestampMs: number;
  readonly correlationId?: string;
  readonly tenantId: string;
  readonly transactionId: string;
  readonly action: TaxAuditAction;
  readonly keyId: string;
  readonly prevHash: string;
  readonly payloadHash: string;
  readonly entryHash: string;
  readonly signature: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type AuditVerificationFindingKind =
  | 'sequence_mismatch'
  | 'chain_broken'
  | 'payload_tampered'
  | 'entry_hash_mismatch'
  | 'unknown_key'
  | 'signature_invalid';

export interface AuditVerificationFinding {
  readonly seq: number;
  readonly entryId: string;
  readonly kind: AuditVerificationFindingKind;
  readonly message: string;
}

export interface AuditVerificationResult {
  readonly valid: boolean;
  readonly checkedCount: number;
  readonly headHash: string;
  readonly findings: readonly AuditVerificationFinding[];
}

export interface TaxMappingJobResult {
  readonly ok: boolean;
  readonly status: number;
  readonly code: string;
  readonly deduplicated: boolean;
  readonly decision?: TaxJurisdictionDecision;
  readonly auditEntry?: SignedTaxAuditEntry;
  readonly error?: string;
}

export interface TaxMappingTelemetryEvent {
  readonly event:
    | 'tax_jurisdiction.mapped'
    | 'tax_jurisdiction.deduplicated'
    | 'tax_jurisdiction.rejected'
    | 'tax_jurisdiction.audit_verified'
    | 'tax_jurisdiction.audit_failed';
  readonly timestampMs: number;
  readonly tenantId: string;
  readonly transactionId?: string;
  readonly jurisdictionCode?: string;
  readonly taxTreatment?: TaxTreatment;
  readonly status: number;
  readonly correlationId?: string;
  readonly auditEntryHash?: string;
}

export interface TaxMappingJobMetrics {
  readonly totalRequests: number;
  readonly mappedCount: number;
  readonly deduplicatedCount: number;
  readonly rejectedCount: number;
  readonly reverseChargeCount: number;
  readonly exemptCount: number;
  readonly locationConflictCount: number;
  readonly auditEntriesCount: number;
  readonly auditVerificationsPassed: number;
  readonly auditVerificationsFailed: number;
}

export interface TaxSigningKey {
  readonly keyId: string;
  readonly secret: string;
}

export interface TaxJurisdictionMappingJobOptions {
  /** Active HMAC-SHA256 signing key for newly appended audit entries. */
  readonly signingKey: TaxSigningKey;
  /** Optional retired/additional verification keys keyed by keyId for key rotation. */
  readonly verificationKeys?: Readonly<Record<string, string>>;
  /** Optional custom rules to merge on top of the built-in jurisdiction table. */
  readonly customRules?: readonly TaxJurisdictionRule[];
  /** Injectable clock for deterministic testing. */
  readonly now?: () => number;
  /** Optional telemetry hook for structured logs/metrics/traces. */
  readonly onEvent?: (event: TaxMappingTelemetryEvent) => void;
}

const DEFAULT_JURISDICTION_RULES: readonly TaxJurisdictionRule[] = [
  // United States (sub-national sales tax rules)
  {
    code: 'US-CA',
    country: 'US',
    region: 'CA',
    name: 'California, United States',
    regime: 'SALES_TAX',
    standardRateBps: 725,
    categoryRateOverridesBps: { digital_services: 0, saas: 0 },
    supportsReverseCharge: false,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'US-NY',
    country: 'US',
    region: 'NY',
    name: 'New York, United States',
    regime: 'SALES_TAX',
    standardRateBps: 800,
    categoryRateOverridesBps: { saas: 800, digital_services: 800 },
    supportsReverseCharge: false,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'US-TX',
    country: 'US',
    region: 'TX',
    name: 'Texas, United States',
    regime: 'SALES_TAX',
    standardRateBps: 625,
    categoryRateOverridesBps: { saas: 500 },
    supportsReverseCharge: false,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'US-WA',
    country: 'US',
    region: 'WA',
    name: 'Washington, United States',
    regime: 'SALES_TAX',
    standardRateBps: 650,
    supportsReverseCharge: false,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'US-OR',
    country: 'US',
    region: 'OR',
    name: 'Oregon, United States',
    regime: 'NONE',
    standardRateBps: 0,
    supportsReverseCharge: false,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'US-DE',
    country: 'US',
    region: 'DE',
    name: 'Delaware, United States',
    regime: 'NONE',
    standardRateBps: 0,
    supportsReverseCharge: false,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'US',
    country: 'US',
    name: 'United States (Default)',
    regime: 'SALES_TAX',
    standardRateBps: 0,
    supportsReverseCharge: false,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  // Canada (provincial HST/GST)
  {
    code: 'CA-ON',
    country: 'CA',
    region: 'ON',
    name: 'Ontario, Canada',
    regime: 'GST',
    standardRateBps: 1300,
    supportsReverseCharge: false,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'CA-QC',
    country: 'CA',
    region: 'QC',
    name: 'Quebec, Canada',
    regime: 'GST',
    standardRateBps: 1498,
    supportsReverseCharge: false,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'CA-BC',
    country: 'CA',
    region: 'BC',
    name: 'British Columbia, Canada',
    regime: 'GST',
    standardRateBps: 1200,
    supportsReverseCharge: false,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'CA',
    country: 'CA',
    name: 'Canada (Federal GST)',
    regime: 'GST',
    standardRateBps: 500,
    supportsReverseCharge: false,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  // European Union VAT
  {
    code: 'DE',
    country: 'DE',
    name: 'Germany',
    regime: 'VAT',
    standardRateBps: 1900,
    categoryRateOverridesBps: { educational: 700, financial_services: 0 },
    supportsReverseCharge: true,
    euMember: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'FR',
    country: 'FR',
    name: 'France',
    regime: 'VAT',
    standardRateBps: 2000,
    categoryRateOverridesBps: { educational: 550, financial_services: 0 },
    supportsReverseCharge: true,
    euMember: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'NL',
    country: 'NL',
    name: 'Netherlands',
    regime: 'VAT',
    standardRateBps: 2100,
    categoryRateOverridesBps: { educational: 900, financial_services: 0 },
    supportsReverseCharge: true,
    euMember: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'IE',
    country: 'IE',
    name: 'Ireland',
    regime: 'VAT',
    standardRateBps: 2300,
    categoryRateOverridesBps: { financial_services: 0 },
    supportsReverseCharge: true,
    euMember: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'ES',
    country: 'ES',
    name: 'Spain',
    regime: 'VAT',
    standardRateBps: 2100,
    categoryRateOverridesBps: { educational: 400, financial_services: 0 },
    supportsReverseCharge: true,
    euMember: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'IT',
    country: 'IT',
    name: 'Italy',
    regime: 'VAT',
    standardRateBps: 2200,
    categoryRateOverridesBps: { financial_services: 0 },
    supportsReverseCharge: true,
    euMember: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  // Rest of World
  {
    code: 'GB',
    country: 'GB',
    name: 'United Kingdom',
    regime: 'VAT',
    standardRateBps: 2000,
    categoryRateOverridesBps: { financial_services: 0 },
    supportsReverseCharge: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'CH',
    country: 'CH',
    name: 'Switzerland',
    regime: 'VAT',
    standardRateBps: 810,
    supportsReverseCharge: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'JP',
    country: 'JP',
    name: 'Japan',
    regime: 'CONSUMPTION_TAX',
    standardRateBps: 1000,
    supportsReverseCharge: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'KR',
    country: 'KR',
    name: 'South Korea',
    regime: 'VAT',
    standardRateBps: 1000,
    categoryRateOverridesBps: { financial_services: 0 },
    supportsReverseCharge: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'SG',
    country: 'SG',
    name: 'Singapore',
    regime: 'GST',
    standardRateBps: 900,
    supportsReverseCharge: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'AU',
    country: 'AU',
    name: 'Australia',
    regime: 'GST',
    standardRateBps: 1000,
    supportsReverseCharge: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
  {
    code: 'AE',
    country: 'AE',
    name: 'United Arab Emirates',
    regime: 'VAT',
    standardRateBps: 500,
    supportsReverseCharge: true,
    ruleVersion: DEFAULT_RULE_VERSION,
  },
];

const ISO2_RE = /^[A-Z]{2}$/;
const REGION_RE = /^[A-Z0-9]{1,6}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const TAX_ID_RE = /^[A-Z0-9][A-Z0-9\-\s]{4,24}$/i;

const textEncoder = new TextEncoder();

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < arr.length; i += 1) {
    out += arr[i].toString(16).padStart(2, '0');
  }
  return out;
}

/** Constant-time string equality for hex digests/signatures. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Deterministic canonical JSON serialization with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  return toHex(digest);
}

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(message));
  return toHex(sig);
}

/** Half-up integer rounding for minor-unit tax calculation using basis points (10_000 bps = 100%). */
export function computeTaxMinor(amountMinor: number, rateBps: number): number {
  if (rateBps <= 0 || amountMinor <= 0) return 0;
  return Math.floor((amountMinor * rateBps + 5_000) / 10_000);
}

function normalizeCountry(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeRegion(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isValidTaxId(raw?: string): boolean {
  if (!raw || typeof raw !== 'string') return false;
  return TAX_ID_RE.test(raw.trim());
}

/**
 * Independently verifies a full signed tax audit chain using Web Crypto.
 * Checks sequence monotonicity, prevHash linkage, canonical payload digest,
 * entry hash integrity, and HMAC-SHA256 signature validity against the key ring.
 */
export async function verifyTaxAuditChain(
  entries: readonly SignedTaxAuditEntry[],
  keyRing: Readonly<Record<string, string>>,
): Promise<AuditVerificationResult> {
  const findings: AuditVerificationFinding[] = [];
  let expectedPrevHash = TAX_AUDIT_GENESIS_HASH;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const expectedSeq = i + 1;

    if (entry.seq !== expectedSeq) {
      findings.push({
        seq: entry.seq,
        entryId: entry.entryId,
        kind: 'sequence_mismatch',
        message: `Expected sequence ${expectedSeq}, got ${entry.seq}`,
      });
    }

    if (!constantTimeEqual(entry.prevHash, expectedPrevHash)) {
      findings.push({
        seq: entry.seq,
        entryId: entry.entryId,
        kind: 'chain_broken',
        message: `prevHash mismatch at seq ${entry.seq}`,
      });
    }

    const recomputedPayloadHash = await sha256Hex(canonicalJson(entry.payload));
    if (!constantTimeEqual(entry.payloadHash, recomputedPayloadHash)) {
      findings.push({
        seq: entry.seq,
        entryId: entry.entryId,
        kind: 'payload_tampered',
        message: `Payload digest mismatch at seq ${entry.seq}`,
      });
    }

    const hashPreimage = `${entry.seq}|${entry.timestampMs}|${entry.tenantId}|${entry.transactionId}|${entry.action}|${entry.prevHash}|${entry.payloadHash}`;
    const recomputedEntryHash = await sha256Hex(hashPreimage);
    if (!constantTimeEqual(entry.entryHash, recomputedEntryHash)) {
      findings.push({
        seq: entry.seq,
        entryId: entry.entryId,
        kind: 'entry_hash_mismatch',
        message: `Entry hash mismatch at seq ${entry.seq}`,
      });
    }

    const secret = keyRing[entry.keyId];
    if (!secret) {
      findings.push({
        seq: entry.seq,
        entryId: entry.entryId,
        kind: 'unknown_key',
        message: `Signing key "${entry.keyId}" not found in key ring`,
      });
    } else {
      const sigPreimage = `${entry.entryHash}|${entry.keyId}|${entry.action}`;
      const expectedSig = await hmacSha256Hex(secret, sigPreimage);
      if (!constantTimeEqual(entry.signature, expectedSig)) {
        findings.push({
          seq: entry.seq,
          entryId: entry.entryId,
          kind: 'signature_invalid',
          message: `Invalid HMAC-SHA256 signature at seq ${entry.seq}`,
        });
      }
    }

    expectedPrevHash = entry.entryHash;
  }

  return {
    valid: findings.length === 0,
    checkedCount: entries.length,
    headHash: entries.length > 0 ? entries[entries.length - 1].entryHash : TAX_AUDIT_GENESIS_HASH,
    findings,
  };
}

export class TaxJurisdictionMappingJob {
  private readonly rules = new Map<string, TaxJurisdictionRule>();
  private readonly keyRing: Record<string, string> = {};
  private activeSigningKey: TaxSigningKey;
  private readonly now: () => number;
  private readonly onEvent?: (event: TaxMappingTelemetryEvent) => void;

  private readonly auditTrail: SignedTaxAuditEntry[] = [];
  private readonly idempotencyCache = new Map<
    string,
    { readonly decision: TaxJurisdictionDecision; readonly auditEntry: SignedTaxAuditEntry }
  >();

  private totalRequests = 0;
  private mappedCount = 0;
  private deduplicatedCount = 0;
  private rejectedCount = 0;
  private reverseChargeCount = 0;
  private exemptCount = 0;
  private locationConflictCount = 0;
  private auditVerificationsPassed = 0;
  private auditVerificationsFailed = 0;

  constructor(options: TaxJurisdictionMappingJobOptions) {
    if (!options.signingKey?.keyId?.trim() || !options.signingKey?.secret?.trim()) {
      throw new Error('TaxJurisdictionMappingJob requires a non-empty signingKey (keyId and secret)');
    }
    this.activeSigningKey = {
      keyId: options.signingKey.keyId.trim(),
      secret: options.signingKey.secret,
    };
    if (options.verificationKeys) {
      for (const [k, v] of Object.entries(options.verificationKeys)) {
        if (k.trim() && v) this.keyRing[k.trim()] = v;
      }
    }
    this.keyRing[this.activeSigningKey.keyId] = this.activeSigningKey.secret;
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;

    for (const rule of DEFAULT_JURISDICTION_RULES) {
      this.rules.set(rule.code.toUpperCase(), rule);
    }
    if (options.customRules) {
      for (const rule of options.customRules) {
        this.rules.set(rule.code.toUpperCase(), rule);
      }
    }
  }

  /** Rotates the active signing key while retaining previous keys in the verification key ring. */
  rotateSigningKey(nextKey: TaxSigningKey): void {
    if (!nextKey.keyId?.trim() || !nextKey.secret?.trim()) {
      throw new Error('Next signing key must have a non-empty keyId and secret');
    }
    const normalized: TaxSigningKey = { keyId: nextKey.keyId.trim(), secret: nextKey.secret };
    this.activeSigningKey = normalized;
    this.keyRing[normalized.keyId] = normalized.secret;
  }

  /** Registers or updates a jurisdiction rule and appends a signed audit entry. */
  async registerRule(
    rule: TaxJurisdictionRule,
    tenantId = 'system',
    correlationId?: string,
  ): Promise<SignedTaxAuditEntry> {
    const code = rule.code.trim().toUpperCase();
    const normalized: TaxJurisdictionRule = {
      ...rule,
      code,
      country: rule.country.trim().toUpperCase(),
      region: rule.region?.trim().toUpperCase(),
    };
    this.rules.set(code, normalized);
    return this.appendAuditEntry({
      tenantId,
      transactionId: `rule:${code}`,
      action: 'rule.registered',
      correlationId,
      payload: {
        code: normalized.code,
        country: normalized.country,
        region: normalized.region ?? null,
        regime: normalized.regime,
        standardRateBps: normalized.standardRateBps,
        supportsReverseCharge: normalized.supportsReverseCharge,
        ruleVersion: normalized.ruleVersion,
      },
    });
  }

  /** Resolves tax jurisdiction for a transaction and records a signed audit entry. */
  async map(input: TaxJurisdictionMappingInput): Promise<TaxMappingJobResult> {
    this.totalRequests += 1;

    const validationError = this.validateInput(input);
    if (validationError) {
      this.rejectedCount += 1;
      const auditEntry = await this.appendAuditEntry({
        tenantId: input.tenantId?.trim() || 'unknown',
        transactionId: input.transactionId?.trim() || 'unknown',
        action: 'mapping.rejected',
        correlationId: input.correlationId,
        payload: {
          code: 'INVALID_INPUT',
          error: validationError,
          idempotencyKey: input.idempotencyKey ?? '',
        },
      });
      this.onEvent?.({
        event: 'tax_jurisdiction.rejected',
        timestampMs: this.now(),
        tenantId: input.tenantId?.trim() || 'unknown',
        transactionId: input.transactionId?.trim() || undefined,
        status: 400,
        correlationId: input.correlationId,
        auditEntryHash: auditEntry.entryHash,
      });
      return {
        ok: false,
        status: 400,
        code: 'INVALID_INPUT',
        deduplicated: false,
        auditEntry,
        error: validationError,
      };
    }

    const idemKey = `${input.tenantId.trim()}:${input.idempotencyKey.trim()}`;
    const existing = this.idempotencyCache.get(idemKey);
    if (existing) {
      this.deduplicatedCount += 1;
      this.onEvent?.({
        event: 'tax_jurisdiction.deduplicated',
        timestampMs: this.now(),
        tenantId: existing.decision.tenantId,
        transactionId: existing.decision.transactionId,
        jurisdictionCode: existing.decision.jurisdictionCode,
        taxTreatment: existing.decision.taxTreatment,
        status: 200,
        correlationId: input.correlationId,
        auditEntryHash: existing.auditEntry.entryHash,
      });
      return {
        ok: true,
        status: 200,
        code: 'MAPPED_DEDUPLICATED',
        deduplicated: true,
        decision: existing.decision,
        auditEntry: existing.auditEntry,
      };
    }

    const sellerCountry = normalizeCountry(input.sellerCountry)!;
    const billingCountry = normalizeCountry(input.billingCountry)!;
    const billingRegion = normalizeRegion(input.billingRegion);
    const ipCountry = normalizeCountry(input.ipCountry);
    const paymentMethodCountry = normalizeCountry(input.paymentMethodCountry);
    const currency = input.currency.trim().toUpperCase();
    const productCategory: ProductTaxCategory = input.productCategory ?? 'digital_services';

    const lookupCode = billingRegion ? `${billingCountry}-${billingRegion}` : billingCountry;
    const rule = this.rules.get(lookupCode) ?? this.rules.get(billingCountry);

    if (!rule) {
      this.rejectedCount += 1;
      const auditEntry = await this.appendAuditEntry({
        tenantId: input.tenantId.trim(),
        transactionId: input.transactionId.trim(),
        action: 'mapping.rejected',
        correlationId: input.correlationId,
        payload: {
          code: 'UNSUPPORTED_JURISDICTION',
          billingCountry,
          billingRegion: billingRegion ?? null,
          lookupCode,
        },
      });
      this.onEvent?.({
        event: 'tax_jurisdiction.rejected',
        timestampMs: this.now(),
        tenantId: input.tenantId.trim(),
        transactionId: input.transactionId.trim(),
        status: 422,
        correlationId: input.correlationId,
        auditEntryHash: auditEntry.entryHash,
      });
      return {
        ok: false,
        status: 422,
        code: 'UNSUPPORTED_JURISDICTION',
        deduplicated: false,
        auditEntry,
        error: `No tax jurisdiction rule registered for "${lookupCode}"`,
      };
    }

    const locationConflict = Boolean(
      (ipCountry && ipCountry !== billingCountry) ||
        (paymentMethodCountry && paymentMethodCountry !== billingCountry),
    );
    if (locationConflict) {
      this.locationConflictCount += 1;
    }

    const evidence: TaxLocationEvidence = {
      resolvedFrom: 'billing_address',
      billingCountry,
      billingRegion,
      ipCountry,
      paymentMethodCountry,
      locationConflict,
    };

    const baseRateBps =
      rule.categoryRateOverridesBps?.[productCategory] ?? rule.standardRateBps;

    let taxTreatment: TaxTreatment = 'standard';
    let effectiveRateBps = baseRateBps;
    let reason = `Standard ${rule.regime} rate applied for ${rule.code}`;

    if (input.taxExemptCertificateId && input.taxExemptCertificateId.trim().length > 0) {
      taxTreatment = 'exempt';
      effectiveRateBps = 0;
      reason = `Tax-exempt certificate ${input.taxExemptCertificateId.trim()} applied`;
      this.exemptCount += 1;
    } else if (
      rule.supportsReverseCharge &&
      sellerCountry !== billingCountry &&
      isValidTaxId(input.buyerTaxId)
    ) {
      taxTreatment = 'reverse_charge';
      effectiveRateBps = 0;
      reason = `Cross-border B2B reverse charge applied (${sellerCountry} -> ${billingCountry})`;
      this.reverseChargeCount += 1;
    } else if (rule.regime === 'NONE' || effectiveRateBps === 0) {
      taxTreatment = rule.regime === 'NONE' ? 'no_tax' : 'zero_rated';
      effectiveRateBps = 0;
      reason =
        rule.regime === 'NONE'
          ? `Jurisdiction ${rule.code} levies no indirect sales/VAT tax`
          : `Zero-rated ${productCategory} in ${rule.code}`;
    }

    const taxAmountMinor = computeTaxMinor(input.amountMinor, effectiveRateBps);
    const grossAmountMinor = input.amountMinor + taxAmountMinor;

    const decision: TaxJurisdictionDecision = {
      transactionId: input.transactionId.trim(),
      tenantId: input.tenantId.trim(),
      jurisdictionCode: rule.code,
      jurisdictionName: rule.name,
      country: rule.country,
      region: rule.region,
      regime: rule.regime,
      taxTreatment,
      productCategory,
      currency,
      effectiveRateBps,
      netAmountMinor: input.amountMinor,
      taxAmountMinor,
      grossAmountMinor,
      ruleVersion: rule.ruleVersion,
      evidence,
      reason,
    };

    const auditEntry = await this.appendAuditEntry({
      tenantId: decision.tenantId,
      transactionId: decision.transactionId,
      action: 'mapping.resolved',
      correlationId: input.correlationId,
      payload: {
        jurisdictionCode: decision.jurisdictionCode,
        regime: decision.regime,
        taxTreatment: decision.taxTreatment,
        productCategory: decision.productCategory,
        currency: decision.currency,
        effectiveRateBps: decision.effectiveRateBps,
        netAmountMinor: decision.netAmountMinor,
        taxAmountMinor: decision.taxAmountMinor,
        grossAmountMinor: decision.grossAmountMinor,
        ruleVersion: decision.ruleVersion,
        locationConflict: decision.evidence.locationConflict,
        sellerCountry,
        billingCountry,
      },
    });

    this.idempotencyCache.set(idemKey, { decision, auditEntry });
    this.mappedCount += 1;

    this.onEvent?.({
      event: 'tax_jurisdiction.mapped',
      timestampMs: this.now(),
      tenantId: decision.tenantId,
      transactionId: decision.transactionId,
      jurisdictionCode: decision.jurisdictionCode,
      taxTreatment: decision.taxTreatment,
      status: 200,
      correlationId: input.correlationId,
      auditEntryHash: auditEntry.entryHash,
    });

    return {
      ok: true,
      status: 200,
      code: 'MAPPED',
      deduplicated: false,
      decision,
      auditEntry,
    };
  }

  /** Verifies the internal signed audit trail (or an externally provided snapshot). */
  async verifyAuditTrail(
    entries: readonly SignedTaxAuditEntry[] = this.auditTrail,
    correlationId?: string,
  ): Promise<AuditVerificationResult> {
    const result = await verifyTaxAuditChain(entries, this.keyRing);
    if (result.valid) {
      this.auditVerificationsPassed += 1;
      this.onEvent?.({
        event: 'tax_jurisdiction.audit_verified',
        timestampMs: this.now(),
        tenantId: 'system',
        status: 200,
        correlationId,
        auditEntryHash: result.headHash,
      });
    } else {
      this.auditVerificationsFailed += 1;
      this.onEvent?.({
        event: 'tax_jurisdiction.audit_failed',
        timestampMs: this.now(),
        tenantId: 'system',
        status: 422,
        correlationId,
        auditEntryHash: result.headHash,
      });
    }
    return result;
  }

  getAuditTrail(offset = 0, limit = 100): readonly SignedTaxAuditEntry[] {
    const start = Math.max(0, Math.floor(offset));
    const count = Math.max(1, Math.min(500, Math.floor(limit)));
    return this.auditTrail.slice(start, start + count);
  }

  getAuditHeadHash(): string {
    return this.auditTrail.length > 0
      ? this.auditTrail[this.auditTrail.length - 1].entryHash
      : TAX_AUDIT_GENESIS_HASH;
  }

  getMetrics(): TaxMappingJobMetrics {
    return {
      totalRequests: this.totalRequests,
      mappedCount: this.mappedCount,
      deduplicatedCount: this.deduplicatedCount,
      rejectedCount: this.rejectedCount,
      reverseChargeCount: this.reverseChargeCount,
      exemptCount: this.exemptCount,
      locationConflictCount: this.locationConflictCount,
      auditEntriesCount: this.auditTrail.length,
      auditVerificationsPassed: this.auditVerificationsPassed,
      auditVerificationsFailed: this.auditVerificationsFailed,
    };
  }

  private validateInput(input: TaxJurisdictionMappingInput): string | null {
    if (!input || typeof input !== 'object') return 'Mapping input must be an object';
    if (!input.idempotencyKey || !input.idempotencyKey.trim()) return 'idempotencyKey is required';
    if (!input.tenantId || !input.tenantId.trim()) return 'tenantId is required';
    if (!input.transactionId || !input.transactionId.trim()) return 'transactionId is required';
    if (
      typeof input.amountMinor !== 'number' ||
      !Number.isSafeInteger(input.amountMinor) ||
      input.amountMinor < 0
    ) {
      return 'amountMinor must be a non-negative safe integer';
    }
    if (!input.currency || !CURRENCY_RE.test(input.currency.trim().toUpperCase())) {
      return 'currency must be a 3-letter ISO 4217 code';
    }
    const sellerCountry = normalizeCountry(input.sellerCountry);
    if (!sellerCountry || !ISO2_RE.test(sellerCountry)) {
      return 'sellerCountry must be a 2-letter ISO 3166-1 alpha-2 code';
    }
    const billingCountry = normalizeCountry(input.billingCountry);
    if (!billingCountry || !ISO2_RE.test(billingCountry)) {
      return 'billingCountry must be a 2-letter ISO 3166-1 alpha-2 code';
    }
    if (input.billingRegion !== undefined && input.billingRegion.trim() !== '') {
      const region = normalizeRegion(input.billingRegion);
      if (!region || !REGION_RE.test(region)) {
        return 'billingRegion must be 1-6 alphanumeric characters';
      }
    }
    return null;
  }

  private async appendAuditEntry(params: {
    readonly tenantId: string;
    readonly transactionId: string;
    readonly action: TaxAuditAction;
    readonly correlationId?: string;
    readonly payload: Readonly<Record<string, unknown>>;
  }): Promise<SignedTaxAuditEntry> {
    const seq = this.auditTrail.length + 1;
    const timestampMs = this.now();
    const prevHash = this.getAuditHeadHash();
    const payloadHash = await sha256Hex(canonicalJson(params.payload));
    const hashPreimage = `${seq}|${timestampMs}|${params.tenantId}|${params.transactionId}|${params.action}|${prevHash}|${payloadHash}`;
    const entryHash = await sha256Hex(hashPreimage);
    const sigPreimage = `${entryHash}|${this.activeSigningKey.keyId}|${params.action}`;
    const signature = await hmacSha256Hex(this.activeSigningKey.secret, sigPreimage);

    const entry: SignedTaxAuditEntry = {
      seq,
      entryId: `tax_aud_${seq.toString().padStart(6, '0')}_${entryHash.slice(0, 12)}`,
      timestampMs,
      correlationId: params.correlationId,
      tenantId: params.tenantId,
      transactionId: params.transactionId,
      action: params.action,
      keyId: this.activeSigningKey.keyId,
      prevHash,
      payloadHash,
      entryHash,
      signature,
      payload: params.payload,
    };

    this.auditTrail.push(entry);
    return entry;
  }
}
