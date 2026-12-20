/**
 * Agent SDK client for feature-flagged tax jurisdiction mapping (#1746).
 */

export const TAX_JURISDICTION_API_PATH = '/api/v1/tax/jurisdiction/resolve';
export const TAX_JURISDICTION_FLAG_HEADER = 'X-Feature-Flag-Tax-Jurisdiction';

export interface SdkTaxEvidence {
  taxIdCountry?: string;
  billingCountry?: string;
  billingSubdivision?: string;
  shippingCountry?: string;
  shippingSubdivision?: string;
  ipCountry?: string;
}

export interface SdkTaxJurisdictionResponse {
  enabled: boolean;
  flag: string;
  reason: string;
  jurisdiction: {
    country: string;
    subdivision: string | null;
    code: string;
    source: string;
    regime: string;
  } | null;
}

export class SdkTaxJurisdictionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'SdkTaxJurisdictionError';
  }
}

export interface ResolveTaxJurisdictionOptions {
  baseUrl?: string;
  apiKey?: string;
  featureFlagEnabled?: boolean;
  traceId?: string;
  fetcher?: typeof fetch;
}

export function buildTaxJurisdictionRequest(
  tenantId: string,
  evidence: SdkTaxEvidence,
  options: ResolveTaxJurisdictionOptions = {},
): { url: string; headers: Record<string, string>; body: string } {
  if (!tenantId || !tenantId.trim()) {
    throw new SdkTaxJurisdictionError('tenantId is required', 400, 'INVALID_TENANT');
  }
  const base = (options.baseUrl ?? '').replace(/\/+$/, '');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    [TAX_JURISDICTION_FLAG_HEADER]: options.featureFlagEnabled === false ? 'false' : 'true',
  };
  if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
  if (options.traceId) headers['X-Trace-Id'] = options.traceId;

  return {
    url: `${base}${TAX_JURISDICTION_API_PATH}`,
    headers,
    body: JSON.stringify({ tenantId: tenantId.trim(), signals: evidence }),
  };
}

export async function resolveTaxJurisdiction(
  tenantId: string,
  evidence: SdkTaxEvidence,
  options: ResolveTaxJurisdictionOptions = {},
): Promise<SdkTaxJurisdictionResponse> {
  if (options.featureFlagEnabled === false) {
    return {
      enabled: false,
      flag: 'tax_jurisdiction_mapping',
      reason: 'sdk_flag_disabled',
      jurisdiction: null,
    };
  }

  const req = buildTaxJurisdictionRequest(tenantId, evidence, options);
  const res = await (options.fetcher ?? fetch)(req.url, {
    method: 'POST',
    headers: req.headers,
    body: req.body,
  });

  if (!res.ok) {
    throw new SdkTaxJurisdictionError(
      `Tax jurisdiction API returned HTTP ${res.status}`,
      res.status,
      'TAX_API_ERROR',
    );
  }

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    throw new SdkTaxJurisdictionError('Invalid JSON from tax jurisdiction API', 502, 'INVALID_RESPONSE');
  }

  const payload =
    typeof parsed === 'object' && parsed !== null && 'data' in parsed
      ? (parsed as { data: unknown }).data
      : parsed;

  if (
    typeof payload !== 'object' ||
    payload === null ||
    typeof (payload as Record<string, unknown>).enabled !== 'boolean'
  ) {
    throw new SdkTaxJurisdictionError('Malformed tax jurisdiction response', 502, 'INVALID_RESPONSE');
  }

  return payload as SdkTaxJurisdictionResponse;
}
