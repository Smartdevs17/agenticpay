import { describe, expect, it } from 'vitest';
import {
  isTaxMappingEnabledForTenant,
  TaxJurisdictionContractError,
  validateTaxJurisdictionJobItem,
  validateTaxMappingFlagPolicy,
} from './index';

describe('payment-types tax jurisdiction mapping contract (#1753)', () => {
  it('validates flag policies and evaluates kill-switch, allow/deny, and rollout deterministically', () => {
    const off = validateTaxMappingFlagPolicy({ enabled: false, rolloutPercent: 100 });
    expect(isTaxMappingEnabledForTenant('tenant-a', off)).toBe(false);

    const scoped = validateTaxMappingFlagPolicy({
      enabled: true,
      rolloutPercent: 0,
      allowTenants: ['tenant-vip'],
      denyTenants: ['tenant-blocked'],
    });
    expect(isTaxMappingEnabledForTenant('tenant-vip', scoped)).toBe(true);
    expect(isTaxMappingEnabledForTenant('tenant-blocked', scoped)).toBe(false);
    expect(isTaxMappingEnabledForTenant('tenant-other', scoped)).toBe(false);

    expect(() => validateTaxMappingFlagPolicy({ enabled: true, rolloutPercent: 150 })).toThrow(
      TaxJurisdictionContractError,
    );
  });

  it('validates job item wire shape and fails closed on invalid fields', () => {
    const item = validateTaxJurisdictionJobItem({
      version: 1,
      jobId: 'job-101',
      idempotencyKey: 'tax-idem-101',
      tenantId: 'tenant-a',
      paymentId: 'pay-101',
      billingCountry: 'US',
      billingSubdivision: 'CA',
      createdAtMs: 1_700_000_000_000,
    });
    expect(item.paymentId).toBe('pay-101');
    expect(Object.isFrozen(item)).toBe(true);

    expect(() => validateTaxJurisdictionJobItem({ version: 2 })).toThrow(TaxJurisdictionContractError);
    expect(() =>
      validateTaxJurisdictionJobItem({
        version: 1,
        jobId: 'job-1',
        idempotencyKey: 'k',
        tenantId: 'tenant-a',
        paymentId: 'pay-1',
        createdAtMs: 0,
      }),
    ).toThrow(/idempotencyKey/);
  });
});
