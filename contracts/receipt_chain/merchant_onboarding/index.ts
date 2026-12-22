/**
 * Signed merchant onboarding jurisdictional routing (#1743).
 *
 * Launching a merchant in a jurisdiction decides which KYB provider vets the
 * file, which reviewer queue approves it, which rail settles payouts and
 * which documents are mandatory. That decision is only safe to act on when it
 * comes from a routing table nobody can edit silently, so the table is
 * published as a versioned document HMAC-signed with a key from a rotating
 * key ring (see RUNBOOK.md). A table older than one already applied is
 * refused, and a table that is signed but not effective yet never routes.
 *
 * Routing resolves per application: a subdivision rule (`US-CA`) wins over its
 * country rule (`US`), the country rule wins over the catch-all (`*`), and an
 * unmapped jurisdiction is an error, never a silent default. The settlement
 * currency must be listed by the matched rule. Every accepted routing decision
 * is appended to a hash-chained receipt, so removing, reordering or editing a
 * routing receipt breaks the chain exactly like the payout tax receipts.
 */
export const MERCHANT_ONBOARDING_ROUTING_FORMAT = 'agenticpay.merchant-onboarding-routing.v1';
export const MERCHANT_ONBOARDING_GENESIS_DIGEST = '0'.repeat(64);
export const MAX_ROUTING_RULES = 256;
export const MAX_ROUTE_REQUIRED_DOCUMENTS = 8;
export const MAX_ROUTE_SETTLEMENT_CURRENCIES = 16;
export const MAX_ROUTE_SLA_HOURS = 2_160;
export const MIN_SECRET_BYTES = 32;
const JURISDICTION = /^(\*|[A-Z]{2}(-[A-Z0-9]{1,3})?)$/;
const KID = /^[A-Za-z0-9._-]{1,64}$/;
const ROUTE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DOCUMENT = /^[a-z][a-z0-9_]{0,63}$/;
const CURRENCY = /^[A-Z]{3}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SUBDIVISION = /^[A-Z0-9]{1,3}$/;
const HEX64 = /^[0-9a-f]{64}$/;
export type MerchantOnboardingRoutingErrorCode =
  | 'MALFORMED'
  | 'DUPLICATE_JURISDICTION'
  | 'KEYRING_INVALID'
  | 'UNKNOWN_KID'
  | 'RETIRED_KID'
  | 'BAD_SIGNATURE'
  | 'VERSION_ROLLBACK'
  | 'NOT_YET_EFFECTIVE'
  | 'UNMAPPED_JURISDICTION'
  | 'UNSUPPORTED_SETTLEMENT_CURRENCY'
  | 'INVALID_ROUTE_REQUEST';
export class MerchantOnboardingRoutingError extends Error {
  readonly code: MerchantOnboardingRoutingErrorCode;
  constructor(code: MerchantOnboardingRoutingErrorCode, message: string) {
    super(message);
    this.name = 'MerchantOnboardingRoutingError';
    this.code = code;
  }
}
function fail(code: MerchantOnboardingRoutingErrorCode, message: string): never {
  throw new MerchantOnboardingRoutingError(code, message);
}
// ---------------------------------------------------------------------------
// Routing table
// ---------------------------------------------------------------------------
export interface MerchantOnboardingRouteRule {
  /** `US`, `US-CA` or the catch-all `*`. Subdivisions override countries. */
  jurisdiction: string;
  /** KYB provider that vets applications in this jurisdiction. */
  kybProvider: string;
  /** Queue that approves or rejects the launched merchant. */
  reviewerQueue: string;
  /** Rail settlement payouts are sent on. */
  payoutRail: string;
  /** Documents every application from this jurisdiction must attach. */
  requiredDocuments: string[];
  /** Settlement currencies this jurisdiction can pay out in. */
  settlementCurrencies: string[];
  /** Route applications from this jurisdiction through manual review. */
  manualReview: boolean;
  /** Reviewer queue SLA in hours (1..2160). */
  slaHours: number;
}
export interface MerchantOnboardingRoutingTable {
  format: typeof MERCHANT_ONBOARDING_ROUTING_FORMAT;
  /** Monotonic; verifiers refuse to go backwards. */
  version: number;
  /** Unix seconds from which the table applies. */
  effectiveFrom: number;
  rules: MerchantOnboardingRouteRule[];
}
export interface SignedMerchantOnboardingRoutingTable {
  table: MerchantOnboardingRoutingTable;
  kid: string;
  /** Hex HMAC-SHA256 over `canonicalMerchantOnboardingRoutingTable(table)`. */
  signature: string;
}
function parseStringArray(
  value: unknown,
  field: string,
  pattern: RegExp,
  max: number,
): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) {
    fail('MALFORMED', `${field} must have 1..${max} entries`);
  }
  const seen = new Set<string>();
  const parsed: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !pattern.test(entry)) {
      fail('MALFORMED', `${field} entries must match ${pattern.source}`);
    }
    if (seen.has(entry)) fail('MALFORMED', `${field} lists ${entry} twice`);
    seen.add(entry);
    parsed.push(entry);
  }
  return parsed;
}
export function parseMerchantOnboardingRoutingTable(input: unknown): MerchantOnboardingRoutingTable {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    fail('MALFORMED', 'routing table must be an object');
  }
  const { format, version, effectiveFrom, rules, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length > 0) fail('MALFORMED', 'routing table has unknown fields');
  if (format !== MERCHANT_ONBOARDING_ROUTING_FORMAT) fail('MALFORMED', `format must be ${MERCHANT_ONBOARDING_ROUTING_FORMAT}`);
  if (!Number.isSafeInteger(version) || (version as number) < 1) fail('MALFORMED', 'version must be a positive integer');
  if (!Number.isSafeInteger(effectiveFrom) || (effectiveFrom as number) < 0) fail('MALFORMED', 'effectiveFrom must be unix seconds');
  if (!Array.isArray(rules) || rules.length === 0 || rules.length > MAX_ROUTING_RULES) {
    fail('MALFORMED', `rules must have 1..${MAX_ROUTING_RULES} entries`);
  }
  const seen = new Set<string>();
  const parsed = rules.map((rule: unknown) => {
    if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) fail('MALFORMED', 'rule must be an object');
    const {
      jurisdiction,
      kybProvider,
      reviewerQueue,
      payoutRail,
      requiredDocuments,
      settlementCurrencies,
      manualReview,
      slaHours,
      ...extra
    } = rule as Record<string, unknown>;
    if (Object.keys(extra).length > 0) fail('MALFORMED', 'rule has unknown fields');
    if (typeof jurisdiction !== 'string' || !JURISDICTION.test(jurisdiction)) {
      fail('MALFORMED', `invalid jurisdiction ${String(jurisdiction)}`);
    }
    for (const [field, value] of [
      ['kybProvider', kybProvider],
      ['reviewerQueue', reviewerQueue],
      ['payoutRail', payoutRail],
    ] as const) {
      if (typeof value !== 'string' || !ROUTE_ID.test(value)) fail('MALFORMED', `invalid ${field} for ${jurisdiction}`);
    }
    if (typeof manualReview !== 'boolean') fail('MALFORMED', `manualReview for ${jurisdiction} must be a boolean`);
    if (!Number.isSafeInteger(slaHours) || (slaHours as number) < 1 || (slaHours as number) > MAX_ROUTE_SLA_HOURS) {
      fail('MALFORMED', `slaHours for ${jurisdiction} must be 1..${MAX_ROUTE_SLA_HOURS}`);
    }
    if (seen.has(jurisdiction)) fail('DUPLICATE_JURISDICTION', `${jurisdiction} is mapped twice`);
    seen.add(jurisdiction);
    return {
      jurisdiction,
      kybProvider: kybProvider as string,
      reviewerQueue: reviewerQueue as string,
      payoutRail: payoutRail as string,
      requiredDocuments: parseStringArray(requiredDocuments, `requiredDocuments for ${jurisdiction}`, DOCUMENT, MAX_ROUTE_REQUIRED_DOCUMENTS),
      settlementCurrencies: parseStringArray(settlementCurrencies, `settlementCurrencies for ${jurisdiction}`, CURRENCY, MAX_ROUTE_SETTLEMENT_CURRENCIES),
      manualReview: manualReview as boolean,
      slaHours: slaHours as number,
    };
  });
  return {
    format: MERCHANT_ONBOARDING_ROUTING_FORMAT,
    version: version as number,
    effectiveFrom: effectiveFrom as number,
    rules: parsed,
  };
}
/** Canonical JSON: fixed key order, rules sorted by jurisdiction. */
export function canonicalMerchantOnboardingRoutingTable(table: MerchantOnboardingRoutingTable): string {
  const parsed = parseMerchantOnboardingRoutingTable(table);
  const rules = [...parsed.rules].sort((a, b) => (a.jurisdiction < b.jurisdiction ? -1 : a.jurisdiction > b.jurisdiction ? 1 : 0));
  return JSON.stringify(
    { ...parsed, rules },
    [
      'format', 'version', 'effectiveFrom', 'rules', 'jurisdiction', 'kybProvider', 'reviewerQueue',
      'payoutRail', 'requiredDocuments', 'settlementCurrencies', 'manualReview', 'slaHours',
    ],
  );
}
// ---------------------------------------------------------------------------
// Key ring
// ---------------------------------------------------------------------------
export interface MerchantOnboardingRoutingKeyRing {
  activeKid: string;
  /** Keys accepted for verification, active one included. */
  keys: ReadonlyMap<string, CryptoKey>;
}
export interface MerchantOnboardingRoutingKeyEnv {
  /** `kid:base64secret,...` — every key still trusted for verification. */
  MERCHANT_ONBOARDING_ROUTING_KEYS?: string;
  /** The kid new tables are signed with; must be listed in the keys variable. */
  MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID?: string;
}
/**
 * Parse the key ring from env. Secrets are never echoed in errors. A missing or
 * inconsistent ring fails closed: no key ring, no merchant launch routing.
 */
export async function parseMerchantOnboardingRoutingKeyRing(
  env: MerchantOnboardingRoutingKeyEnv,
): Promise<MerchantOnboardingRoutingKeyRing> {
  const raw = env.MERCHANT_ONBOARDING_ROUTING_KEYS?.trim();
  const activeKid = env.MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID?.trim();
  if (!raw || !activeKid) {
    fail('KEYRING_INVALID', 'MERCHANT_ONBOARDING_ROUTING_KEYS and MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID are required');
  }
  const keys = new Map<string, CryptoKey>();
  for (const entry of raw.split(',')) {
    const separator = entry.indexOf(':');
    const kid = entry.slice(0, separator).trim();
    const secret = entry.slice(separator + 1).trim();
    if (separator <= 0 || !KID.test(kid)) {
      fail('KEYRING_INVALID', 'every MERCHANT_ONBOARDING_ROUTING_KEYS entry must be kid:base64secret');
    }
    if (keys.has(kid)) fail('KEYRING_INVALID', `kid ${kid} is listed twice`);
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = base64Decode(secret);
    } catch {
      fail('KEYRING_INVALID', `secret for kid ${kid} is not base64`);
    }
    if (bytes.byteLength < MIN_SECRET_BYTES) {
      fail('KEYRING_INVALID', `secret for kid ${kid} must be at least ${MIN_SECRET_BYTES} bytes`);
    }
    keys.set(kid, await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']));
  }
  if (!keys.has(activeKid)) fail('KEYRING_INVALID', `active kid ${activeKid} is not in MERCHANT_ONBOARDING_ROUTING_KEYS`);
  return { activeKid, keys };
}
export async function signMerchantOnboardingRoutingTable(
  table: MerchantOnboardingRoutingTable,
  ring: MerchantOnboardingRoutingKeyRing,
): Promise<SignedMerchantOnboardingRoutingTable> {
  const key = ring.keys.get(ring.activeKid);
  if (!key) fail('KEYRING_INVALID', 'active key is missing');
  const signature = await crypto.subtle.sign('HMAC', key, utf8(canonicalMerchantOnboardingRoutingTable(table)));
  return { table: parseMerchantOnboardingRoutingTable(table), kid: ring.activeKid, signature: toHex(new Uint8Array(signature)) };
}
export interface VerifiedMerchantOnboardingRoutingTable {
  table: MerchantOnboardingRoutingTable;
  kid: string;
  /** True when signed by a key that is still trusted but no longer active: re-sign soon. */
  signedWithRetiringKey: boolean;
  rules: ReadonlyMap<string, MerchantOnboardingRouteRule>;
}
export interface VerifyMerchantOnboardingRoutingTableOptions {
  nowSeconds: number;
  /** Highest table version already applied; an older table is a rollback. */
  minVersion?: number;
  /** Kids explicitly revoked (for example after a leak) even if still listed. */
  revokedKids?: ReadonlySet<string>;
}
export async function verifyMerchantOnboardingRoutingTable(
  signed: unknown,
  ring: MerchantOnboardingRoutingKeyRing,
  options: VerifyMerchantOnboardingRoutingTableOptions,
): Promise<VerifiedMerchantOnboardingRoutingTable> {
  if (typeof signed !== 'object' || signed === null || Array.isArray(signed)) {
    fail('MALFORMED', 'signed routing table must be an object');
  }
  const { table, kid, signature } = signed as Record<string, unknown>;
  if (typeof kid !== 'string' || !KID.test(kid)) fail('MALFORMED', 'kid is invalid');
  if (typeof signature !== 'string' || !HEX64.test(signature)) fail('MALFORMED', 'signature must be 32 bytes of lowercase hex');
  if (options.revokedKids?.has(kid)) fail('RETIRED_KID', `kid ${kid} has been revoked`);
  const key = ring.keys.get(kid);
  if (!key) fail('UNKNOWN_KID', `kid ${kid} is not in the key ring`);
  const parsed = parseMerchantOnboardingRoutingTable(table);
  const valid = await crypto.subtle.verify('HMAC', key, fromHex(signature), utf8(canonicalMerchantOnboardingRoutingTable(parsed)));
  if (!valid) fail('BAD_SIGNATURE', 'routing table signature does not verify');
  if (parsed.effectiveFrom > options.nowSeconds) fail('NOT_YET_EFFECTIVE', `routing table v${parsed.version} is not effective yet`);
  if (options.minVersion !== undefined && parsed.version < options.minVersion) {
    fail('VERSION_ROLLBACK', `routing table v${parsed.version} is older than applied v${options.minVersion}`);
  }
  return {
    table: parsed,
    kid,
    signedWithRetiringKey: kid !== ring.activeKid,
    rules: new Map(parsed.rules.map((rule) => [rule.jurisdiction, rule])),
  };
}
// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------
export interface MerchantOnboardingRouteRequest {
  tenantId: string;
  merchantId: string;
  /** ISO 3166-1 alpha-2 country the merchant launches in. */
  countryCode: string;
  /** Optional ISO 3166-2 suffix, e.g. `CA` for `US-CA`. */
  subdivisionCode?: string;
  settlementCurrency: string;
  projectedMonthlyVolumeUsd: number;
  /** Unix seconds the routing decision is taken at. */
  at: number;
}
export interface MerchantOnboardingRouteDecision {
  /** Jurisdiction of the rule actually applied (subdivision, country or `*`). */
  matchedJurisdiction: string;
  kybProvider: string;
  reviewerQueue: string;
  payoutRail: string;
  requiredDocuments: string[];
  settlementCurrencies: string[];
  manualReview: boolean;
  slaHours: number;
  tableVersion: number;
  kid: string;
}
function validateRouteRequest(request: MerchantOnboardingRouteRequest): MerchantOnboardingRouteRequest {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    fail('INVALID_ROUTE_REQUEST', 'route request must be an object');
  }
  const { tenantId, merchantId, countryCode, subdivisionCode, settlementCurrency, projectedMonthlyVolumeUsd, at } =
    request as Record<string, unknown>;
  if (typeof tenantId !== 'string' || !ID.test(tenantId)) fail('INVALID_ROUTE_REQUEST', 'tenantId is invalid');
  if (typeof merchantId !== 'string' || !ID.test(merchantId)) fail('INVALID_ROUTE_REQUEST', 'merchantId is invalid');
  if (typeof countryCode !== 'string' || !/^[A-Z]{2}$/.test(countryCode)) {
    fail('INVALID_ROUTE_REQUEST', 'countryCode must be a 2-letter ISO code');
  }
  if (subdivisionCode !== undefined) {
    if (typeof subdivisionCode !== 'string' || !SUBDIVISION.test(subdivisionCode)) {
      fail('INVALID_ROUTE_REQUEST', 'subdivisionCode must be 1-3 letters or digits');
    }
  }
  if (typeof settlementCurrency !== 'string' || !CURRENCY.test(settlementCurrency)) {
    fail('INVALID_ROUTE_REQUEST', 'settlementCurrency must be a 3-letter code');
  }
  if (typeof projectedMonthlyVolumeUsd !== 'number' || !Number.isFinite(projectedMonthlyVolumeUsd) || projectedMonthlyVolumeUsd < 0) {
    fail('INVALID_ROUTE_REQUEST', 'projectedMonthlyVolumeUsd must be a non-negative finite number');
  }
  if (!Number.isSafeInteger(at) || at <= 0) fail('INVALID_ROUTE_REQUEST', 'at must be unix seconds');
  return {
    tenantId,
    merchantId,
    countryCode,
    ...(subdivisionCode === undefined ? {} : { subdivisionCode }),
    settlementCurrency,
    projectedMonthlyVolumeUsd,
    at,
  };
}
/**
 * Resolve the routing rule for one onboarding application. Subdivision first,
 * then country, then the catch-all; anything else is an unmapped jurisdiction.
 */
export async function resolveMerchantOnboardingRoute(
  verified: VerifiedMerchantOnboardingRoutingTable,
  request: MerchantOnboardingRouteRequest | unknown,
): Promise<MerchantOnboardingRouteDecision> {
  const validated = validateRouteRequest(request as MerchantOnboardingRouteRequest);
  const candidates = validated.subdivisionCode
    ? [`${validated.countryCode}-${validated.subdivisionCode}`, validated.countryCode, '*']
    : [validated.countryCode, '*'];
  const rule = candidates.map((jurisdiction) => verified.rules.get(jurisdiction)).find((found) => found !== undefined);
  if (!rule) {
    fail('UNMAPPED_JURISDICTION', `no routing rule for ${candidates[0]}`);
  }
  if (!rule.settlementCurrencies.includes(validated.settlementCurrency)) {
    fail(
      'UNSUPPORTED_SETTLEMENT_CURRENCY',
      `${rule.jurisdiction} does not settle in ${validated.settlementCurrency}`,
    );
  }
  return {
    matchedJurisdiction: rule.jurisdiction,
    kybProvider: rule.kybProvider,
    reviewerQueue: rule.reviewerQueue,
    payoutRail: rule.payoutRail,
    requiredDocuments: [...rule.requiredDocuments],
    settlementCurrencies: [...rule.settlementCurrencies],
    manualReview: rule.manualReview,
    slaHours: rule.slaHours,
    tableVersion: verified.table.version,
    kid: verified.kid,
  };
}
// ---------------------------------------------------------------------------
// Routing receipt chain
// ---------------------------------------------------------------------------
export interface MerchantOnboardingRouteReceiptInput {
  receiptId: string;
  tenantId: string;
  merchantId: string;
  /** Jurisdiction of the rule actually applied. */
  jurisdiction: string;
  settlementCurrency: string;
  tableVersion: number;
  kid: string;
  kybProvider: string;
  payoutRail: string;
  manualReview: boolean;
  /** Unix seconds the routing decision was taken at. */
  issuedAt: number;
}
export interface MerchantOnboardingRouteReceipt extends MerchantOnboardingRouteReceiptInput {
  version: 1;
  sequence: number;
  previousDigest: string;
  digest: string;
}
function receiptPayload(receipt: Omit<MerchantOnboardingRouteReceipt, 'digest'>): string {
  return JSON.stringify(receipt, [
    'version', 'sequence', 'previousDigest', 'receiptId', 'tenantId', 'merchantId', 'jurisdiction',
    'settlementCurrency', 'tableVersion', 'kid', 'kybProvider', 'payoutRail', 'manualReview', 'issuedAt',
  ]);
}
function validateReceiptInput(input: MerchantOnboardingRouteReceiptInput): void {
  if (
    !input || typeof input !== 'object' ||
    typeof input.receiptId !== 'string' || !ID.test(input.receiptId) ||
    typeof input.tenantId !== 'string' || !ID.test(input.tenantId) ||
    typeof input.merchantId !== 'string' || !ID.test(input.merchantId) ||
    typeof input.jurisdiction !== 'string' || !JURISDICTION.test(input.jurisdiction) ||
    typeof input.settlementCurrency !== 'string' || !CURRENCY.test(input.settlementCurrency) ||
    !Number.isSafeInteger(input.tableVersion) || input.tableVersion < 1 ||
    typeof input.kid !== 'string' || !KID.test(input.kid) ||
    typeof input.kybProvider !== 'string' || !ROUTE_ID.test(input.kybProvider) ||
    typeof input.payoutRail !== 'string' || !ROUTE_ID.test(input.payoutRail) ||
    typeof input.manualReview !== 'boolean' ||
    !Number.isSafeInteger(input.issuedAt) || input.issuedAt <= 0
  ) {
    fail('MALFORMED', 'invalid routing receipt input');
  }
}
export async function appendMerchantOnboardingRouteReceipt(
  previous: MerchantOnboardingRouteReceipt | null,
  input: MerchantOnboardingRouteReceiptInput,
): Promise<MerchantOnboardingRouteReceipt> {
  validateReceiptInput(input);
  const body: Omit<MerchantOnboardingRouteReceipt, 'digest'> = {
    version: 1,
    sequence: previous ? previous.sequence + 1 : 0,
    previousDigest: previous ? previous.digest : MERCHANT_ONBOARDING_GENESIS_DIGEST,
    receiptId: input.receiptId,
    tenantId: input.tenantId,
    merchantId: input.merchantId,
    jurisdiction: input.jurisdiction,
    settlementCurrency: input.settlementCurrency,
    tableVersion: input.tableVersion,
    kid: input.kid,
    kybProvider: input.kybProvider,
    payoutRail: input.payoutRail,
    manualReview: input.manualReview,
    issuedAt: input.issuedAt,
  };
  return { ...body, digest: await sha256Hex(receiptPayload(body)) };
}
export type MerchantOnboardingRouteReceiptChainResult =
  | { ok: true; head: string }
  | { ok: false; brokenAt: number; reason: string };
/** Verify a chain from genesis, or from `anchor` (the digest before receipts[0]). */
export async function verifyMerchantOnboardingRouteReceiptChain(
  receipts: readonly MerchantOnboardingRouteReceipt[],
  anchor: { digest: string; sequence: number } = {
    digest: MERCHANT_ONBOARDING_GENESIS_DIGEST,
    sequence: -1,
  },
): Promise<MerchantOnboardingRouteReceiptChainResult> {
  let previousDigest = anchor.digest;
  let expectedSequence = anchor.sequence + 1;
  for (let index = 0; index < receipts.length; index += 1) {
    const receipt = receipts[index];
    if (receipt?.version !== 1 || receipt.sequence !== expectedSequence) {
      return { ok: false, brokenAt: index, reason: 'sequence gap or unknown receipt version' };
    }
    if (receipt.previousDigest !== previousDigest) {
      return { ok: false, brokenAt: index, reason: 'previous digest mismatch' };
    }
    const { digest, ...body } = receipt;
    try {
      validateReceiptInput(body);
    } catch {
      return { ok: false, brokenAt: index, reason: 'receipt fields are invalid' };
    }
    if ((await sha256Hex(receiptPayload(body))) !== digest) {
      return { ok: false, brokenAt: index, reason: 'digest mismatch' };
    }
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
  for (let i = 0; i < out.length; i += 1) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function base64Decode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error('not base64');
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}
