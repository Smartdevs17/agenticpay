/**
 * Feature-flagged tax jurisdiction mapping engine (#1746).
 *
 * Gates tax jurisdiction resolution behind `TAX_JURISDICTION_MAPPING_FLAG` with
 * kill-switch override, explicit tenant allowlist/denylist, and deterministic
 * percentage rollout bucketing. When disabled, returns a safe `enabled: false`
 * envelope instead of throwing or mutating caller flows.
 */

export const TAX_JURISDICTION_MAPPING_FLAG = 'tax_jurisdiction_mapping';

export interface TaxJurisdictionFlagConfig {
  /** Global kill switch; when false, mapping is disabled for every tenant. */
  enabled: boolean;
  /** Deterministic rollout percentage 0..100 applied when tenant is not on allow/deny list. */
  rolloutPercent?: number;
  allowTenants?: readonly string[];
  denyTenants?: readonly string[];
}

export interface TaxEvidenceSignals {
  taxIdCountry?: string | null;
  billingCountry?: string | null;
  billingSubdivision?: string | null;
  shippingCountry?: string | null;
  shippingSubdivision?: string | null;
  ipCountry?: string | null;
}

export type TaxSignalSource = 'tax_id' | 'billing_address' | 'shipping_address' | 'ip_geo';

export interface ResolvedTaxJurisdiction {
  readonly country: string;
  readonly subdivision: string | null;
  readonly code: string;
  readonly source: TaxSignalSource;
  readonly regime: 'US_SALES_TAX' | 'EU_VAT' | 'UK_VAT' | 'CA_GST_HST' | 'ROW_STANDARD';
}

export type FlagDecisionReason =
  | 'kill_switch_off'
  | 'tenant_denied'
  | 'tenant_allowed'
  | 'rollout_included'
  | 'rollout_excluded';

export type TaxJurisdictionMappingOutcome =
  | {
      readonly enabled: false;
      readonly flag: typeof TAX_JURISDICTION_MAPPING_FLAG;
      readonly reason: FlagDecisionReason;
      readonly jurisdiction: null;
    }
  | {
      readonly enabled: true;
      readonly flag: typeof TAX_JURISDICTION_MAPPING_FLAG;
      readonly reason: FlagDecisionReason;
      readonly jurisdiction: ResolvedTaxJurisdiction | null;
    };

export interface TaxMappingTelemetryEvent {
  readonly event:
    | 'tax_jurisdiction_mapping.flag_disabled'
    | 'tax_jurisdiction_mapping.resolved'
    | 'tax_jurisdiction_mapping.unresolved';
  readonly tenantId: string;
  readonly traceId?: string;
  readonly reason: FlagDecisionReason;
  readonly jurisdictionCode: string | null;
  readonly source: TaxSignalSource | null;
}

export interface TaxMappingCounters {
  flagDisabled: number;
  resolved: number;
  unresolved: number;
}

export class TaxJurisdictionFlagError extends Error {
  readonly code: 'INVALID_FLAG_CONFIG' | 'INVALID_TENANT';

  constructor(code: 'INVALID_FLAG_CONFIG' | 'INVALID_TENANT', message: string) {
    super(message);
    this.name = 'TaxJurisdictionFlagError';
    this.code = code;
  }
}

const TENANT_PATTERN = /^[A-Za-z0-9._-]{2,64}$/;
const ISO2_PATTERN = /^[A-Z]{2}$/;
const SUBDIVISION_PATTERN = /^[A-Z0-9]{1,3}$/;

const COUNTRY_ALIASES: Readonly<Record<string, string>> = {
  USA: 'US',
  UNITED_STATES: 'US',
  UK: 'GB',
  GBR: 'GB',
  DEU: 'DE',
  FRA: 'FR',
  CAN: 'CA',
  CHE: 'CH',
  AUS: 'AU',
  JPN: 'JP',
};

const EU_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE',
  'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
]);

function bucketForTenant(tenantId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < tenantId.length; i += 1) {
    hash ^= tenantId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 100;
}

export function normalizeCountryCode(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase().replace(/\s+/g, '_');
  if (!cleaned) return null;
  const mapped = COUNTRY_ALIASES[cleaned] ?? cleaned;
  return ISO2_PATTERN.test(mapped) ? mapped : null;
}

export function normalizeSubdivisionCode(country: string, raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase();
  if (!cleaned) return null;
  const stripped = cleaned.startsWith(`${country}-`) ? cleaned.slice(country.length + 1) : cleaned;
  return SUBDIVISION_PATTERN.test(stripped) ? stripped : null;
}

function regimeForCountry(country: string): ResolvedTaxJurisdiction['regime'] {
  if (country === 'US') return 'US_SALES_TAX';
  if (country === 'GB') return 'UK_VAT';
  if (country === 'CA') return 'CA_GST_HST';
  if (EU_COUNTRIES.has(country)) return 'EU_VAT';
  return 'ROW_STANDARD';
}

export function evaluateTaxJurisdictionFlag(
  tenantId: string,
  config: TaxJurisdictionFlagConfig,
): { enabled: boolean; reason: FlagDecisionReason } {
  if (typeof tenantId !== 'string' || !TENANT_PATTERN.test(tenantId.trim())) {
    throw new TaxJurisdictionFlagError('INVALID_TENANT', 'tenantId must be 2-64 valid identifier characters');
  }
  const rolloutPercent = config.rolloutPercent ?? 100;
  if (!Number.isFinite(rolloutPercent) || rolloutPercent < 0 || rolloutPercent > 100) {
    throw new TaxJurisdictionFlagError(
      'INVALID_FLAG_CONFIG',
      'rolloutPercent must be between 0 and 100',
    );
  }

  const safeTenant = tenantId.trim();
  if (!config.enabled) {
    return { enabled: false, reason: 'kill_switch_off' };
  }
  if (config.denyTenants?.includes(safeTenant)) {
    return { enabled: false, reason: 'tenant_denied' };
  }
  if (config.allowTenants?.includes(safeTenant)) {
    return { enabled: true, reason: 'tenant_allowed' };
  }
  const bucket = bucketForTenant(safeTenant);
  return bucket < rolloutPercent
    ? { enabled: true, reason: 'rollout_included' }
    : { enabled: false, reason: 'rollout_excluded' };
}

export function resolveJurisdictionSignals(
  signals: TaxEvidenceSignals,
): ResolvedTaxJurisdiction | null {
  const candidates: Array<{
    source: TaxSignalSource;
    country?: string | null;
    subdivision?: string | null;
  }> = [
    { source: 'tax_id', country: signals.taxIdCountry },
    { source: 'billing_address', country: signals.billingCountry, subdivision: signals.billingSubdivision },
    { source: 'shipping_address', country: signals.shippingCountry, subdivision: signals.shippingSubdivision },
    { source: 'ip_geo', country: signals.ipCountry },
  ];

  for (const candidate of candidates) {
    const country = normalizeCountryCode(candidate.country);
    if (!country) continue;
    const subdivision = normalizeSubdivisionCode(country, candidate.subdivision);
    const code = subdivision ? `${country}-${subdivision}` : country;
    return Object.freeze({
      country,
      subdivision,
      code,
      source: candidate.source,
      regime: regimeForCountry(country),
    });
  }
  return null;
}

export class FeatureFlaggedTaxJurisdictionMapper {
  private readonly counters: TaxMappingCounters = {
    flagDisabled: 0,
    resolved: 0,
    unresolved: 0,
  };

  constructor(
    private readonly getFlagConfig: () => TaxJurisdictionFlagConfig,
    private readonly onEvent?: (event: TaxMappingTelemetryEvent) => void,
  ) {}

  getCounters(): Readonly<TaxMappingCounters> {
    return Object.freeze({ ...this.counters });
  }

  map(
    tenantId: string,
    signals: TaxEvidenceSignals,
    options: { traceId?: string } = {},
  ): TaxJurisdictionMappingOutcome {
    const decision = evaluateTaxJurisdictionFlag(tenantId, this.getFlagConfig());

    if (!decision.enabled) {
      this.counters.flagDisabled += 1;
      this.onEvent?.({
        event: 'tax_jurisdiction_mapping.flag_disabled',
        tenantId,
        traceId: options.traceId,
        reason: decision.reason,
        jurisdictionCode: null,
        source: null,
      });
      return Object.freeze({
        enabled: false,
        flag: TAX_JURISDICTION_MAPPING_FLAG,
        reason: decision.reason,
        jurisdiction: null,
      });
    }

    const jurisdiction = resolveJurisdictionSignals(signals);
    if (jurisdiction) {
      this.counters.resolved += 1;
      this.onEvent?.({
        event: 'tax_jurisdiction_mapping.resolved',
        tenantId,
        traceId: options.traceId,
        reason: decision.reason,
        jurisdictionCode: jurisdiction.code,
        source: jurisdiction.source,
      });
    } else {
      this.counters.unresolved += 1;
      this.onEvent?.({
        event: 'tax_jurisdiction_mapping.unresolved',
        tenantId,
        traceId: options.traceId,
        reason: decision.reason,
        jurisdictionCode: null,
        source: null,
      });
    }

    return Object.freeze({
      enabled: true,
      flag: TAX_JURISDICTION_MAPPING_FLAG,
      reason: decision.reason,
      jurisdiction,
    });
  }
}
