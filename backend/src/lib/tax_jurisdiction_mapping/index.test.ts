import { describe, expect, it } from 'vitest';
import {
  evaluateTaxJurisdictionFlag,
  FeatureFlaggedTaxJurisdictionMapper,
  TAX_JURISDICTION_MAPPING_FLAG,
  TaxJurisdictionFlagError,
  type TaxJurisdictionFlagConfig,
  type TaxMappingTelemetryEvent,
} from './index';

describe('FeatureFlaggedTaxJurisdictionMapper (#1746)', () => {
  it('returns disabled envelope when kill switch is off or tenant is denied', () => {
    const events: TaxMappingTelemetryEvent[] = [];
    let config: TaxJurisdictionFlagConfig = { enabled: false };
    const mapper = new FeatureFlaggedTaxJurisdictionMapper(() => config, (e) => events.push(e));

    const off = mapper.map('tenant-1', { billingCountry: 'US', billingSubdivision: 'CA' });
    expect(off).toEqual({
      enabled: false,
      flag: TAX_JURISDICTION_MAPPING_FLAG,
      reason: 'kill_switch_off',
      jurisdiction: null,
    });

    config = { enabled: true, rolloutPercent: 100, denyTenants: ['tenant-1'] };
    const denied = mapper.map('tenant-1', { billingCountry: 'US' });
    expect(denied.enabled).toBe(false);
    expect(denied.reason).toBe('tenant_denied');
    expect(mapper.getCounters().flagDisabled).toBe(2);
    expect(events).toHaveLength(2);
  });

  it('resolves signals in strict priority order and normalizes aliases and regimes when enabled', () => {
    const events: TaxMappingTelemetryEvent[] = [];
    const mapper = new FeatureFlaggedTaxJurisdictionMapper(
      () => ({ enabled: true, rolloutPercent: 0, allowTenants: ['tenant-vip'] }),
      (e) => events.push(e),
    );

    const us = mapper.map(
      'tenant-vip',
      { billingCountry: 'USA', billingSubdivision: 'US-CA', ipCountry: 'DE' },
      { traceId: 'tr-us' },
    );
    expect(us.enabled).toBe(true);
    expect(us.jurisdiction).toEqual({
      country: 'US',
      subdivision: 'CA',
      code: 'US-CA',
      source: 'billing_address',
      regime: 'US_SALES_TAX',
    });

    const uk = mapper.map('tenant-vip', { taxIdCountry: 'UK', billingCountry: 'DE' });
    expect(uk.jurisdiction).toMatchObject({ country: 'GB', source: 'tax_id', regime: 'UK_VAT' });

    const de = mapper.map('tenant-vip', { ipCountry: 'deu' });
    expect(de.jurisdiction).toMatchObject({ country: 'DE', source: 'ip_geo', regime: 'EU_VAT' });

    const none = mapper.map('tenant-vip', { billingCountry: 'INVALID' });
    expect(none.enabled).toBe(true);
    expect(none.jurisdiction).toBeNull();
    expect(mapper.getCounters()).toEqual({ flagDisabled: 0, resolved: 3, unresolved: 1 });
    expect(events[0].traceId).toBe('tr-us');
  });

  it('buckets tenants deterministically and fails closed on invalid rollout configs', () => {
    const cfg: TaxJurisdictionFlagConfig = { enabled: true, rolloutPercent: 50 };
    const first = evaluateTaxJurisdictionFlag('tenant-deterministic', cfg);
    const second = evaluateTaxJurisdictionFlag('tenant-deterministic', cfg);
    expect(first).toEqual(second);

    expect(() => evaluateTaxJurisdictionFlag('tenant-a', { enabled: true, rolloutPercent: 101 })).toThrow(
      TaxJurisdictionFlagError,
    );
    expect(() => evaluateTaxJurisdictionFlag('', { enabled: true })).toThrow(TaxJurisdictionFlagError);
  });
});
