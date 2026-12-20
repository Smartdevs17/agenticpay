/**
 * Shared payment-types contract for feature-flagged tax jurisdiction mapping (#1753).
 *
 * Dependency-free wire types, strict fail-closed validators, and deterministic
 * rollout bucketing shared between payment producers and the edge worker job
 * (`workers/src/jobs/tax_jurisdiction_mapping.ts`).
 */

export const TAX_JURISDICTION_FLAG_KEY = 'tax_jurisdiction_mapping';

export interface TaxMappingFlagPolicy {
  readonly enabled: boolean;
  readonly rolloutPercent: number;
  readonly allowTenants: readonly string[];
  readonly denyTenants: readonly string[];
}

export interface TaxJurisdictionJobItem {
  readonly version: 1;
  readonly jobId: string;
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly paymentId: string;
  readonly billingCountry?: string;
  readonly billingSubdivision?: string;
  readonly shippingCountry?: string;
  readonly ipCountry?: string;
  readonly createdAtMs: number;
}

export interface TaxJurisdictionMappingResult {
  readonly paymentId: string;
  readonly jurisdictionCode: string;
  readonly country: string;
  readonly subdivision: string | null;
}

export type TaxJurisdictionContractErrorCode = 'INVALID_POLICY' | 'INVALID_JOB_ITEM';

export class TaxJurisdictionContractError extends Error {
  readonly code: TaxJurisdictionContractErrorCode;

  constructor(code: TaxJurisdictionContractErrorCode, message: string) {
    super(message);
    this.name = 'TaxJurisdictionContractError';
    this.code = code;
  }
}

const ID_PATTERN = /^[A-Za-z0-9:._-]{2,128}$/;

function fnv1aBucket(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 100;
}

export function validateTaxMappingFlagPolicy(input: unknown): TaxMappingFlagPolicy {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new TaxJurisdictionContractError('INVALID_POLICY', 'flag policy must be an object');
  }
  const data = input as Record<string, unknown>;
  if (typeof data.enabled !== 'boolean') {
    throw new TaxJurisdictionContractError('INVALID_POLICY', 'enabled must be a boolean');
  }
  const rolloutPercent = data.rolloutPercent === undefined ? 100 : data.rolloutPercent;
  if (typeof rolloutPercent !== 'number' || !Number.isFinite(rolloutPercent) || rolloutPercent < 0 || rolloutPercent > 100) {
    throw new TaxJurisdictionContractError('INVALID_POLICY', 'rolloutPercent must be between 0 and 100');
  }
  const allowTenants = Array.isArray(data.allowTenants) ? data.allowTenants.map(String) : [];
  const denyTenants = Array.isArray(data.denyTenants) ? data.denyTenants.map(String) : [];

  return Object.freeze({
    enabled: data.enabled,
    rolloutPercent,
    allowTenants: Object.freeze(allowTenants),
    denyTenants: Object.freeze(denyTenants),
  });
}

export function validateTaxJurisdictionJobItem(input: unknown): TaxJurisdictionJobItem {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new TaxJurisdictionContractError('INVALID_JOB_ITEM', 'job item must be an object');
  }
  const data = input as Record<string, unknown>;
  if (data.version !== 1) {
    throw new TaxJurisdictionContractError('INVALID_JOB_ITEM', 'version must be 1');
  }
  for (const field of ['jobId', 'idempotencyKey', 'tenantId', 'paymentId'] as const) {
    const val = data[field];
    if (typeof val !== 'string' || !ID_PATTERN.test(val)) {
      throw new TaxJurisdictionContractError('INVALID_JOB_ITEM', `invalid ${field}`);
    }
  }
  if (typeof data.createdAtMs !== 'number' || !Number.isFinite(data.createdAtMs) || data.createdAtMs < 0) {
    throw new TaxJurisdictionContractError('INVALID_JOB_ITEM', 'createdAtMs must be a non-negative timestamp');
  }

  return Object.freeze({
    version: 1,
    jobId: data.jobId as string,
    idempotencyKey: data.idempotencyKey as string,
    tenantId: data.tenantId as string,
    paymentId: data.paymentId as string,
    billingCountry: typeof data.billingCountry === 'string' ? data.billingCountry : undefined,
    billingSubdivision: typeof data.billingSubdivision === 'string' ? data.billingSubdivision : undefined,
    shippingCountry: typeof data.shippingCountry === 'string' ? data.shippingCountry : undefined,
    ipCountry: typeof data.ipCountry === 'string' ? data.ipCountry : undefined,
    createdAtMs: data.createdAtMs,
  });
}

export function isTaxMappingEnabledForTenant(
  tenantId: string,
  policy: TaxMappingFlagPolicy,
): boolean {
  const validated = validateTaxMappingFlagPolicy(policy);
  if (!validated.enabled) return false;
  if (validated.denyTenants.includes(tenantId)) return false;
  if (validated.allowTenants.includes(tenantId)) return true;
  return fnv1aBucket(tenantId) < validated.rolloutPercent;
}
