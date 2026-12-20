/**
 * Tax jurisdiction mapping with feature flag support (#1746).
 *
 * Enables tax jurisdiction mapping functionality behind a feature flag for
 * gradual rollout and A/B testing. The feature flag is checked at runtime
 * and can be toggled per-tenant without redeployment.
 */

export interface TaxJurisdictionMapping {
  jurisdiction: string;
  taxType: string;
  rateBps: number; // basis points (1/100th of a percent)
  reverseCharge: boolean;
  code: string;
}

export interface FeatureFlag {
  enabled: boolean;
  rolloutPercentage: number;
  enabledTenants: Set<string>;
  disabledTenants: Set<string>;
}

export class TaxJurisdictionMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaxJurisdictionMappingError';
  }
}

const FEATURE_FLAGS = new Map<string, FeatureFlag>();

export function initializeTaxJurisdictionFeatureFlag(
  enabled = false,
  rolloutPercentage = 0,
  enabledTenants: string[] = [],
  disabledTenants: string[] = []
): void {
  FEATURE_FLAGS.set('tax_jurisdiction_mapping', {
    enabled,
    rolloutPercentage: Math.max(0, Math.min(100, rolloutPercentage)),
    enabledTenants: new Set(enabledTenants),
    disabledTenants: new Set(disabledTenants),
  });
}

function hashTenantId(tenantId: string): number {
  let hash = 0;
  for (let i = 0; i < tenantId.length; i++) {
    hash = (hash << 5) - hash + tenantId.charCodeAt(i);
    hash = hash & hash; // Convert to 32bit integer
  }
  return Math.abs(hash);
}

export function isTaxJurisdictionMappingEnabled(tenantId: string): boolean {
  const flag = FEATURE_FLAGS.get('tax_jurisdiction_mapping');
  if (!flag) return false;

  // Explicit overrides take precedence
  if (flag.disabledTenants.has(tenantId)) return false;
  if (flag.enabledTenants.has(tenantId)) return true;

  // Global flag
  if (!flag.enabled) return false;

  // Percentage-based rollout (deterministic per tenant)
  if (flag.rolloutPercentage === 100) return true;
  if (flag.rolloutPercentage === 0) return false;

  const hash = hashTenantId(tenantId);
  return (hash % 100) < flag.rolloutPercentage;
}

export function validateTaxJurisdictionMapping(input: unknown): TaxJurisdictionMapping {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new TaxJurisdictionMappingError('Tax jurisdiction mapping must be an object');
  }
  const data = input as Record<string, unknown>;

  if (typeof data.jurisdiction !== 'string' || data.jurisdiction.length === 0) {
    throw new TaxJurisdictionMappingError('jurisdiction must be a non-empty string');
  }
  if (typeof data.taxType !== 'string' || data.taxType.length === 0) {
    throw new TaxJurisdictionMappingError('taxType must be a non-empty string');
  }
  if (typeof data.rateBps !== 'number' || !Number.isInteger(data.rateBps) || data.rateBps < 0 || data.rateBps > 10000) {
    throw new TaxJurisdictionMappingError('rateBps must be an integer between 0 and 10000');
  }
  if (typeof data.reverseCharge !== 'boolean') {
    throw new TaxJurisdictionMappingError('reverseCharge must be a boolean');
  }
  if (typeof data.code !== 'string' || data.code.length === 0) {
    throw new TaxJurisdictionMappingError('code must be a non-empty string');
  }

  return {
    jurisdiction: data.jurisdiction,
    taxType: data.taxType,
    rateBps: data.rateBps,
    reverseCharge: data.reverseCharge,
    code: data.code,
  };
}

export function resolveTaxMapping(tenantId: string, jurisdiction: string, mappings: TaxJurisdictionMapping[]): TaxJurisdictionMapping | null {
  if (!isTaxJurisdictionMappingEnabled(tenantId)) {
    throw new TaxJurisdictionMappingError('Tax jurisdiction mapping feature is not enabled for this tenant');
  }

  return mappings.find((m) => m.jurisdiction === jurisdiction) ?? null;
}
