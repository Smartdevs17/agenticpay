/**
 * Signed tax jurisdiction mapping and tax receipt chain (#1834).
 *
 * The mapping says, per jurisdiction (ISO 3166-1 country or ISO 3166-2
 * subdivision), how much to withhold and which report the payout belongs on.
 * It is published as a versioned document HMAC-signed with a key from a key
 * ring, so payouts never act on an edited or unsigned table. The key ring holds
 * one active key (signs) plus any keys still being retired (verify only), which
 * is what makes rotation possible without a payout outage; see RUNBOOK.md.
 *
 * Every withholding decision is recorded as a receipt that commits to the
 * mapping version and key id it was made under and to the previous receipt's
 * digest, so a missing, reordered or edited receipt breaks the chain.
 */

export const TAX_MAPPING_FORMAT = 'agenticpay.tax-jurisdiction-mapping.v1';
export const MAX_WITHHOLDING_BPS = 10_000;
export const MIN_SECRET_BYTES = 32;
export const GENESIS_RECEIPT_DIGEST = '0'.repeat(64);

const JURISDICTION = /^[A-Z]{2}(-[A-Z0-9]{1,3})?$/;
const KID = /^[A-Za-z0-9._-]{1,64}$/;
const FORM = /^[A-Za-z0-9 ._/-]{1,32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,37})$/;

export type TaxMappingErrorCode =
  | 'MALFORMED'
  | 'DUPLICATE_JURISDICTION'
  | 'KEYRING_INVALID'
  | 'UNKNOWN_KID'
  | 'RETIRED_KID'
  | 'BAD_SIGNATURE'
  | 'NOT_YET_EFFECTIVE'
  | 'VERSION_ROLLBACK';

export class TaxMappingError extends Error {
  readonly code: TaxMappingErrorCode;

  constructor(code: TaxMappingErrorCode, message: string) {
    super(message);
    this.name = 'TaxMappingError';
    this.code = code;
  }
}

function fail(code: TaxMappingErrorCode, message: string): never {
  throw new TaxMappingError(code, message);
}

export interface TaxJurisdictionRule {
  /** `US`, `DE`, `US-CA`, ... Subdivision rules override their country. */
  jurisdiction: string;
  /** Withholding in basis points of the gross amount, 0..10000. */
  withholdingBps: number;
  /** Report the payout is filed on, e.g. `1099-NEC` or `DAC7`. */
  reportingForm: string;
}

export interface TaxJurisdictionMapping {
  format: typeof TAX_MAPPING_FORMAT;
  /** Monotonic; verifiers refuse to go backwards. */
  version: number;
  /** Unix seconds from which the mapping applies. */
  effectiveFrom: number;
  rules: TaxJurisdictionRule[];
}

export interface SignedTaxJurisdictionMapping {
  mapping: TaxJurisdictionMapping;
  kid: string;
  /** Hex HMAC-SHA256 over `canonicalTaxMapping(mapping)`. */
  signature: string;
}

// ---------------------------------------------------------------------------
// Key ring
// ---------------------------------------------------------------------------

export interface TaxMappingKeyRing {
  activeKid: string;
  /** Keys accepted for verification, active one included. */
  keys: ReadonlyMap<string, CryptoKey>;
}

export interface TaxMappingKeyEnv {
  /** `kid:base64secret,kid:base64secret` — every key still trusted for verification. */
  TAX_MAPPING_KEYS?: string;
  /** The kid new mappings are signed with; must be listed in TAX_MAPPING_KEYS. */
  TAX_MAPPING_ACTIVE_KID?: string;
}

/**
 * Parse the key ring from env. Secrets are never echoed in errors. A missing or
 * inconsistent ring fails closed: no key ring, no payouts.
 */
export async function parseTaxMappingKeyRing(env: TaxMappingKeyEnv): Promise<TaxMappingKeyRing> {
  const raw = env.TAX_MAPPING_KEYS?.trim();
  const activeKid = env.TAX_MAPPING_ACTIVE_KID?.trim();
  if (!raw || !activeKid) fail('KEYRING_INVALID', 'TAX_MAPPING_KEYS and TAX_MAPPING_ACTIVE_KID are required');

  const keys = new Map<string, CryptoKey>();
  for (const entry of raw.split(',')) {
    const separator = entry.indexOf(':');
    const kid = entry.slice(0, separator).trim();
    const secret = entry.slice(separator + 1).trim();
    if (separator <= 0 || !KID.test(kid)) fail('KEYRING_INVALID', 'every TAX_MAPPING_KEYS entry must be kid:base64secret');
    if (keys.has(kid)) fail('KEYRING_INVALID', `kid ${kid} is listed twice`);
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = base64Decode(secret);
    } catch {
      fail('KEYRING_INVALID', `secret for kid ${kid} is not base64`);
    }
    if (bytes.byteLength < MIN_SECRET_BYTES) fail('KEYRING_INVALID', `secret for kid ${kid} must be at least ${MIN_SECRET_BYTES} bytes`);
    keys.set(kid, await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']));
  }
  if (!keys.has(activeKid)) fail('KEYRING_INVALID', `active kid ${activeKid} is not in TAX_MAPPING_KEYS`);
  return { activeKid, keys };
}

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

export function parseTaxMapping(input: unknown): TaxJurisdictionMapping {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) fail('MALFORMED', 'mapping must be an object');
  const { format, version, effectiveFrom, rules, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length > 0) fail('MALFORMED', 'mapping has unknown fields');
  if (format !== TAX_MAPPING_FORMAT) fail('MALFORMED', `format must be ${TAX_MAPPING_FORMAT}`);
  if (!Number.isSafeInteger(version) || (version as number) < 1) fail('MALFORMED', 'version must be a positive integer');
  if (!Number.isSafeInteger(effectiveFrom) || (effectiveFrom as number) < 0) fail('MALFORMED', 'effectiveFrom must be unix seconds');
  if (!Array.isArray(rules) || rules.length === 0 || rules.length > 1000) fail('MALFORMED', 'rules must have 1..1000 entries');

  const seen = new Set<string>();
  const parsed = rules.map((rule: unknown) => {
    if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) fail('MALFORMED', 'rule must be an object');
    const { jurisdiction, withholdingBps, reportingForm, ...extra } = rule as Record<string, unknown>;
    if (Object.keys(extra).length > 0) fail('MALFORMED', 'rule has unknown fields');
    if (typeof jurisdiction !== 'string' || !JURISDICTION.test(jurisdiction)) fail('MALFORMED', `invalid jurisdiction ${String(jurisdiction)}`);
    if (!Number.isInteger(withholdingBps) || (withholdingBps as number) < 0 || (withholdingBps as number) > MAX_WITHHOLDING_BPS) {
      fail('MALFORMED', `withholdingBps for ${jurisdiction} must be 0..${MAX_WITHHOLDING_BPS}`);
    }
    if (typeof reportingForm !== 'string' || !FORM.test(reportingForm)) fail('MALFORMED', `invalid reportingForm for ${jurisdiction}`);
    if (seen.has(jurisdiction)) fail('DUPLICATE_JURISDICTION', `${jurisdiction} is mapped twice`);
    seen.add(jurisdiction);
    return { jurisdiction, withholdingBps: withholdingBps as number, reportingForm };
  });

  return { format: TAX_MAPPING_FORMAT, version: version as number, effectiveFrom: effectiveFrom as number, rules: parsed };
}

/** Canonical JSON: fixed key order, rules sorted by jurisdiction. */
export function canonicalTaxMapping(mapping: TaxJurisdictionMapping): string {
  const parsed = parseTaxMapping(mapping);
  const rules = [...parsed.rules].sort((a, b) => (a.jurisdiction < b.jurisdiction ? -1 : a.jurisdiction > b.jurisdiction ? 1 : 0));
  return JSON.stringify({ ...parsed, rules }, ['format', 'version', 'effectiveFrom', 'rules', 'jurisdiction', 'withholdingBps', 'reportingForm']);
}

export async function signTaxMapping(mapping: TaxJurisdictionMapping, ring: TaxMappingKeyRing): Promise<SignedTaxJurisdictionMapping> {
  const key = ring.keys.get(ring.activeKid);
  if (!key) fail('KEYRING_INVALID', 'active key is missing');
  const signature = await crypto.subtle.sign('HMAC', key, utf8(canonicalTaxMapping(mapping)));
  return { mapping: parseTaxMapping(mapping), kid: ring.activeKid, signature: toHex(new Uint8Array(signature)) };
}

export interface VerifiedTaxMapping {
  mapping: TaxJurisdictionMapping;
  kid: string;
  /** True when signed by a key that is still trusted but no longer active: re-sign soon. */
  signedWithRetiringKey: boolean;
  rules: ReadonlyMap<string, TaxJurisdictionRule>;
}

export interface VerifyTaxMappingOptions {
  nowSeconds: number;
  /** Highest version already applied; an older mapping is a rollback. */
  minVersion?: number;
  /** Kids explicitly revoked (for example after a leak) even if still listed. */
  revokedKids?: ReadonlySet<string>;
}

export async function verifyTaxMapping(
  signed: unknown,
  ring: TaxMappingKeyRing,
  options: VerifyTaxMappingOptions,
): Promise<VerifiedTaxMapping> {
  if (typeof signed !== 'object' || signed === null || Array.isArray(signed)) fail('MALFORMED', 'signed mapping must be an object');
  const { mapping, kid, signature } = signed as Record<string, unknown>;
  if (typeof kid !== 'string' || !KID.test(kid)) fail('MALFORMED', 'kid is invalid');
  if (typeof signature !== 'string' || !HEX64.test(signature)) fail('MALFORMED', 'signature must be 32 bytes of lowercase hex');
  if (options.revokedKids?.has(kid)) fail('RETIRED_KID', `kid ${kid} has been revoked`);
  const key = ring.keys.get(kid);
  if (!key) fail('UNKNOWN_KID', `kid ${kid} is not in the key ring`);

  const parsed = parseTaxMapping(mapping);
  const valid = await crypto.subtle.verify('HMAC', key, fromHex(signature), utf8(canonicalTaxMapping(parsed)));
  if (!valid) fail('BAD_SIGNATURE', 'mapping signature does not verify');
  if (parsed.effectiveFrom > options.nowSeconds) fail('NOT_YET_EFFECTIVE', `mapping v${parsed.version} is not effective yet`);
  if (options.minVersion !== undefined && parsed.version < options.minVersion) {
    fail('VERSION_ROLLBACK', `mapping v${parsed.version} is older than applied v${options.minVersion}`);
  }
  return {
    mapping: parsed,
    kid,
    signedWithRetiringKey: kid !== ring.activeKid,
    rules: new Map(parsed.rules.map((rule) => [rule.jurisdiction, rule])),
  };
}

/** Subdivision first (`US-CA`), then its country (`US`); undefined when unmapped. */
export function resolveTaxRule(verified: VerifiedTaxMapping, jurisdiction: string): TaxJurisdictionRule | undefined {
  if (!JURISDICTION.test(jurisdiction)) return undefined;
  return verified.rules.get(jurisdiction) ?? verified.rules.get(jurisdiction.slice(0, 2));
}

// ---------------------------------------------------------------------------
// Receipt chain
// ---------------------------------------------------------------------------

export interface TaxReceiptInput {
  payoutId: string;
  itemId: string;
  /** Jurisdiction of the rule actually applied (may be the country for a subdivision). */
  jurisdiction: string;
  mappingVersion: number;
  kid: string;
  grossMinor: string;
  withheldMinor: string;
  reportingForm: string;
  issuedAt: number;
}

export interface TaxReceipt extends TaxReceiptInput {
  version: 1;
  sequence: number;
  previousDigest: string;
  digest: string;
}

function receiptPayload(receipt: Omit<TaxReceipt, 'digest'>): string {
  return JSON.stringify(receipt, [
    'version', 'sequence', 'previousDigest', 'payoutId', 'itemId', 'jurisdiction', 'mappingVersion',
    'kid', 'grossMinor', 'withheldMinor', 'reportingForm', 'issuedAt',
  ]);
}

function validateReceiptInput(input: TaxReceiptInput): void {
  if (
    !input || typeof input !== 'object' ||
    typeof input.payoutId !== 'string' || !ID.test(input.payoutId) ||
    typeof input.itemId !== 'string' || !ID.test(input.itemId) ||
    typeof input.jurisdiction !== 'string' || !JURISDICTION.test(input.jurisdiction) ||
    !Number.isSafeInteger(input.mappingVersion) || input.mappingVersion < 1 ||
    typeof input.kid !== 'string' || !KID.test(input.kid) ||
    typeof input.grossMinor !== 'string' || !AMOUNT.test(input.grossMinor) ||
    typeof input.withheldMinor !== 'string' || !AMOUNT.test(input.withheldMinor) ||
    BigInt(input.withheldMinor) > BigInt(input.grossMinor) ||
    typeof input.reportingForm !== 'string' || !FORM.test(input.reportingForm) ||
    !Number.isSafeInteger(input.issuedAt) || input.issuedAt <= 0
  ) {
    fail('MALFORMED', 'invalid tax receipt input');
  }
}

export async function appendTaxReceipt(previous: TaxReceipt | null, input: TaxReceiptInput): Promise<TaxReceipt> {
  validateReceiptInput(input);
  const body: Omit<TaxReceipt, 'digest'> = {
    version: 1,
    sequence: previous ? previous.sequence + 1 : 0,
    previousDigest: previous ? previous.digest : GENESIS_RECEIPT_DIGEST,
    payoutId: input.payoutId,
    itemId: input.itemId,
    jurisdiction: input.jurisdiction,
    mappingVersion: input.mappingVersion,
    kid: input.kid,
    grossMinor: input.grossMinor,
    withheldMinor: input.withheldMinor,
    reportingForm: input.reportingForm,
    issuedAt: input.issuedAt,
  };
  return { ...body, digest: await sha256Hex(receiptPayload(body)) };
}

export type TaxReceiptChainResult = { ok: true; head: string } | { ok: false; brokenAt: number; reason: string };

/** Verify a chain from genesis, or from `anchor` (the digest before receipts[0]). */
export async function verifyTaxReceiptChain(
  receipts: readonly TaxReceipt[],
  anchor: { digest: string; sequence: number } = { digest: GENESIS_RECEIPT_DIGEST, sequence: -1 },
): Promise<TaxReceiptChainResult> {
  let previousDigest = anchor.digest;
  let expectedSequence = anchor.sequence + 1;
  for (let index = 0; index < receipts.length; index++) {
    const receipt = receipts[index];
    if (receipt?.version !== 1 || receipt.sequence !== expectedSequence) {
      return { ok: false, brokenAt: index, reason: 'sequence gap or unknown receipt version' };
    }
    if (receipt.previousDigest !== previousDigest) return { ok: false, brokenAt: index, reason: 'previous digest mismatch' };
    const { digest, ...body } = receipt;
    try {
      validateReceiptInput(body);
    } catch {
      return { ok: false, brokenAt: index, reason: 'receipt fields are invalid' };
    }
    if ((await sha256Hex(receiptPayload(body))) !== digest) return { ok: false, brokenAt: index, reason: 'digest mismatch' };
    previousDigest = digest;
    expectedSequence += 1;
  }
  return { ok: true, head: previousDigest };
}

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------

function utf8(value: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(value);
}

async function sha256Hex(value: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(value))));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function base64Decode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error('not base64');
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
