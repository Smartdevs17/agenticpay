/**
 * Tax jurisdiction mapping plans (#1752).
 *
 * A tenant publishes a short plan that maps tax jurisdictions to the tax
 * treatment its payments get. Jurisdictions use the same `US` / `US-CA` form
 * the backend resolver in `backend/src/events/tax_jurisdiction_mapping`
 * produces, so a resolved payment jurisdiction can be looked up directly.
 *
 *   # comments start with '#'
 *   map DE    -> vat rate=19 reverse_charge=b2b code=DE-STD
 *   map US-CA -> sales_tax rate=7.25
 *   map US    -> sales_tax rate=0
 *   default   -> none
 *
 * Lookup goes subdivision, then country, then `default`. Plans have a
 * content digest (SHA-256 over the canonical mappings, via Web Crypto), which
 * the delivery module (`./delivery.ts`) uses to deliver each published plan
 * exactly once per target. Dependency free.
 */

export const TAX_TYPES = ['vat', 'gst', 'sales_tax', 'none'] as const;
export type TaxType = (typeof TAX_TYPES)[number];
export type ReverseCharge = 'b2b' | 'all';

export const MAX_TAX_PLAN_BYTES = 16 * 1024;
export const MAX_TAX_MAPPINGS = 500;
/** Rates are percentages with up to two decimals, stored as basis points. */
export const MAX_TAX_RATE_BPS = 10_000;

export interface TaxTreatment {
  taxType: TaxType;
  /** Basis points: 19% is 1900. Always 0 for `none`. */
  rateBps: number;
  reverseCharge: ReverseCharge | null;
  /** Optional tenant tax code, e.g. an ERP tax code. */
  code: string | null;
}

export interface TaxMapping extends TaxTreatment {
  /** `DE` or `US-CA`. */
  jurisdiction: string;
  line: number;
}

export interface TaxMappingPlan {
  tenantId: string;
  mappings: TaxMapping[];
  defaultTreatment: TaxTreatment | null;
}

export type TaxMappingSource = 'subdivision' | 'country' | 'default';

export interface TaxMappingResolution extends TaxTreatment {
  jurisdiction: string;
  /** The plan entry that matched: `US-CA`, `US` or `default`. */
  matched: string;
  source: TaxMappingSource;
}

export type TaxMappingErrorCode =
  | 'PLAN_TOO_LARGE'
  | 'SYNTAX_ERROR'
  | 'INVALID_JURISDICTION'
  | 'INVALID_TAX_TYPE'
  | 'INVALID_RATE'
  | 'DUPLICATE_MAPPING'
  | 'EMPTY_PLAN'
  | 'INVALID_TENANT'
  | 'UNMAPPED_JURISDICTION';

export const TAX_MAPPING_HTTP_STATUS: Record<TaxMappingErrorCode, number> = {
  PLAN_TOO_LARGE: 413,
  SYNTAX_ERROR: 422,
  INVALID_JURISDICTION: 422,
  INVALID_TAX_TYPE: 422,
  INVALID_RATE: 422,
  DUPLICATE_MAPPING: 422,
  EMPTY_PLAN: 422,
  INVALID_TENANT: 404,
  UNMAPPED_JURISDICTION: 404,
};

export class TaxMappingError extends Error {
  readonly code: TaxMappingErrorCode;
  readonly line?: number;

  constructor(code: TaxMappingErrorCode, message: string, line?: number) {
    super(message);
    this.name = 'TaxMappingError';
    this.code = code;
    if (line !== undefined) this.line = line;
  }
}

const JURISDICTION = /^[A-Z]{2}(-[A-Z0-9]{1,3})?$/;
const TENANT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const RATE = /^(0|[1-9][0-9]{0,2})(\.[0-9]{1,2})?$/;
const CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const OPTION_KEYS = new Set(['rate', 'reverse_charge', 'code']);

function parseRate(raw: string, line: number): number {
  if (!RATE.test(raw)) throw new TaxMappingError('INVALID_RATE', 'rate must be a percentage with at most two decimals', line);
  const [whole, fraction = ''] = raw.split('.');
  const bps = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (bps > MAX_TAX_RATE_BPS) throw new TaxMappingError('INVALID_RATE', 'rate cannot exceed 100', line);
  return bps;
}

function parseTreatment(spec: string, line: number): TaxTreatment {
  const [taxType, ...options] = spec.trim().split(/\s+/);
  if (!(TAX_TYPES as readonly string[]).includes(taxType ?? '')) {
    throw new TaxMappingError('INVALID_TAX_TYPE', `tax type must be one of ${TAX_TYPES.join(', ')}`, line);
  }
  const values = new Map<string, string>();
  for (const option of options) {
    const separator = option.indexOf('=');
    const key = separator === -1 ? option : option.slice(0, separator);
    const value = separator === -1 ? '' : option.slice(separator + 1);
    if (!OPTION_KEYS.has(key) || value.length === 0) {
      throw new TaxMappingError('SYNTAX_ERROR', `unknown option "${key.slice(0, 32)}"; use rate=, reverse_charge= or code=`, line);
    }
    if (values.has(key)) throw new TaxMappingError('SYNTAX_ERROR', `option ${key} is given twice`, line);
    values.set(key, value);
  }
  const type = taxType as TaxType;
  const rate = values.get('rate');
  if (type === 'none' && (rate !== undefined || values.has('reverse_charge'))) {
    throw new TaxMappingError('INVALID_RATE', 'tax type none takes no rate or reverse_charge', line);
  }
  if (type !== 'none' && rate === undefined) throw new TaxMappingError('INVALID_RATE', `${type} needs a rate`, line);
  const reverseCharge = values.get('reverse_charge');
  if (reverseCharge !== undefined && reverseCharge !== 'b2b' && reverseCharge !== 'all') {
    throw new TaxMappingError('SYNTAX_ERROR', 'reverse_charge must be b2b or all', line);
  }
  if (reverseCharge !== undefined && type === 'sales_tax') {
    throw new TaxMappingError('SYNTAX_ERROR', 'sales_tax has no reverse charge', line);
  }
  const code = values.get('code');
  if (code !== undefined && !CODE.test(code)) throw new TaxMappingError('SYNTAX_ERROR', 'code must be 1-32 letters, digits, . _ or -', line);
  return {
    taxType: type,
    rateBps: rate === undefined ? 0 : parseRate(rate, line),
    reverseCharge: (reverseCharge as ReverseCharge | undefined) ?? null,
    code: code ?? null,
  };
}

export function parseTaxMappingPlan(tenantId: unknown, source: unknown): TaxMappingPlan {
  if (typeof tenantId !== 'string' || !TENANT.test(tenantId)) throw new TaxMappingError('INVALID_TENANT', 'tenantId is invalid');
  if (typeof source !== 'string') throw new TaxMappingError('SYNTAX_ERROR', 'source must be a string');
  if (new TextEncoder().encode(source).byteLength > MAX_TAX_PLAN_BYTES) {
    throw new TaxMappingError('PLAN_TOO_LARGE', `plans are limited to ${MAX_TAX_PLAN_BYTES} bytes`);
  }
  const mappings: TaxMapping[] = [];
  const seen = new Set<string>();
  let defaultTreatment: TaxTreatment | null = null;

  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = index + 1;
    const text = lines[index].replace(/#.*$/, '').trim();
    if (text.length === 0) continue;
    const arrow = text.indexOf('->');
    if (arrow === -1) throw new TaxMappingError('SYNTAX_ERROR', 'expected "map <jurisdiction> -> <tax type>" or "default -> <tax type>"', line);
    const head = text.slice(0, arrow).trim().split(/\s+/);
    const treatment = parseTreatment(text.slice(arrow + 2), line);
    if (head.length === 1 && head[0] === 'default') {
      if (defaultTreatment) throw new TaxMappingError('DUPLICATE_MAPPING', 'default is given twice', line);
      defaultTreatment = treatment;
      continue;
    }
    if (head.length !== 2 || head[0] !== 'map') {
      throw new TaxMappingError('SYNTAX_ERROR', 'expected "map <jurisdiction> -> <tax type>" or "default -> <tax type>"', line);
    }
    const jurisdiction = head[1];
    if (!JURISDICTION.test(jurisdiction)) {
      throw new TaxMappingError('INVALID_JURISDICTION', 'jurisdiction must look like DE or US-CA', line);
    }
    if (seen.has(jurisdiction)) throw new TaxMappingError('DUPLICATE_MAPPING', `${jurisdiction} is mapped twice`, line);
    if (mappings.length >= MAX_TAX_MAPPINGS) throw new TaxMappingError('PLAN_TOO_LARGE', `at most ${MAX_TAX_MAPPINGS} mappings`, line);
    seen.add(jurisdiction);
    mappings.push({ jurisdiction, ...treatment, line });
  }

  if (mappings.length === 0 && !defaultTreatment) throw new TaxMappingError('EMPTY_PLAN', 'plan has no mappings');
  return { tenantId, mappings, defaultTreatment };
}

function treatmentOf(entry: TaxTreatment): TaxTreatment {
  return { taxType: entry.taxType, rateBps: entry.rateBps, reverseCharge: entry.reverseCharge, code: entry.code };
}

/** Subdivision first, then its country, then the plan default. */
export function resolveTaxMapping(plan: TaxMappingPlan, jurisdiction: unknown): TaxMappingResolution {
  if (typeof jurisdiction !== 'string' || !JURISDICTION.test(jurisdiction)) {
    throw new TaxMappingError('INVALID_JURISDICTION', 'jurisdiction must look like DE or US-CA');
  }
  const exact = plan.mappings.find((mapping) => mapping.jurisdiction === jurisdiction);
  if (exact) {
    return { jurisdiction, matched: exact.jurisdiction, source: jurisdiction.includes('-') ? 'subdivision' : 'country', ...treatmentOf(exact) };
  }
  const country = jurisdiction.slice(0, 2);
  const parent = country !== jurisdiction ? plan.mappings.find((mapping) => mapping.jurisdiction === country) : undefined;
  if (parent) return { jurisdiction, matched: parent.jurisdiction, source: 'country', ...treatmentOf(parent) };
  if (plan.defaultTreatment) return { jurisdiction, matched: 'default', source: 'default', ...treatmentOf(plan.defaultTreatment) };
  throw new TaxMappingError('UNMAPPED_JURISDICTION', `${jurisdiction} is not mapped and the plan has no default`);
}

/** Canonical, order-independent JSON of what a plan does (line numbers excluded). */
export function canonicalTaxMappingPlan(plan: TaxMappingPlan): string {
  const entries = [...plan.mappings]
    .sort((a, b) => (a.jurisdiction < b.jurisdiction ? -1 : 1))
    .map((mapping) => [mapping.jurisdiction, mapping.taxType, mapping.rateBps, mapping.reverseCharge, mapping.code]);
  const fallback = plan.defaultTreatment
    ? [plan.defaultTreatment.taxType, plan.defaultTreatment.rateBps, plan.defaultTreatment.reverseCharge, plan.defaultTreatment.code]
    : null;
  return JSON.stringify(['agenticpay.tax-mapping.v1', plan.tenantId, entries, fallback]);
}

export async function taxMappingPlanDigest(plan: TaxMappingPlan): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalTaxMappingPlan(plan)));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export * from './delivery';
