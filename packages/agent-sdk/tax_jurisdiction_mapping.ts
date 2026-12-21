/**
 * Tax jurisdiction mapping SDK (#1746).
 *
 * Client SDK for tax jurisdiction mapping with feature flag awareness.
 * Automatically checks feature flag status before API calls and provides
 * graceful fallbacks when the feature is disabled.
 */

export { type TaxJurisdictionMapping, TaxJurisdictionMappingError } from '../../backend/src/lib/tax_jurisdiction_mapping';

export interface TaxMappingClient {
  checkFeatureEnabled(tenantId: string): Promise<boolean>;
  resolveMapping(tenantId: string, jurisdiction: string): Promise<TaxJurisdictionMapping | null>;
}

interface TaxJurisdictionMapping {
  jurisdiction: string;
  taxType: string;
  rateBps: number;
  reverseCharge: boolean;
  code: string;
}

class TaxJurisdictionMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaxJurisdictionMappingError';
  }
}

export function createTaxMappingClient(apiBaseUrl: string, apiKey: string): TaxMappingClient {
  async function fetchWithAuth(url: string): Promise<Response> {
    const response = await fetch(url, {
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    });
    return response;
  }

  return {
    async checkFeatureEnabled(tenantId: string): Promise<boolean> {
      try {
        const response = await fetchWithAuth(`${apiBaseUrl}/api/features/tax_jurisdiction_mapping?tenantId=${encodeURIComponent(tenantId)}`);
        if (!response.ok) return false;
        const data = await response.json();
        return data.enabled === true;
      } catch {
        return false;
      }
    },

    async resolveMapping(tenantId: string, jurisdiction: string): Promise<TaxJurisdictionMapping | null> {
      const enabled = await this.checkFeatureEnabled(tenantId);
      if (!enabled) {
        throw new TaxJurisdictionMappingError('Tax jurisdiction mapping feature is not enabled for this tenant');
      }

      const response = await fetchWithAuth(
        `${apiBaseUrl}/api/tax-mappings/resolve?tenantId=${encodeURIComponent(tenantId)}&jurisdiction=${encodeURIComponent(jurisdiction)}`
      );

      if (response.status === 404) return null;
      if (!response.ok) {
        throw new TaxJurisdictionMappingError(`Failed to resolve tax mapping: ${response.statusText}`);
      }

      const data = await response.json();
      return data.data;
    },
  };
}
