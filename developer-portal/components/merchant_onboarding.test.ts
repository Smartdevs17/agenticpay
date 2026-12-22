import { describe, expect, it } from 'vitest';
import { MerchantOnboardingRouter } from '../../backend/src/routes/merchant_onboarding/index';
import { MerchantOnboardingPortalController } from './merchant_onboarding';

describe('MerchantOnboardingPortalController', () => {
  it('computes enterprise checklist readiness and tracks submitted single and batch applications', () => {
    const router = new MerchantOnboardingRouter({ now: () => 1_700_000_000_000 });
    const portal = new MerchantOnboardingPortalController('tenant-portal-1', router);

    const incomplete = portal.previewTier(2_000_000, 1200, ['business_registration']);
    expect(incomplete.tier).toBe('enterprise');
    expect(incomplete.quota.dedicatedShard).toBe(true);
    expect(incomplete.readyToSubmit).toBe(false);

    const ready = portal.previewTier(2_000_000, 1200, [
      'business_registration',
      'beneficial_ownership',
      'pci_attestation',
    ]);
    expect(ready.readyToSubmit).toBe(true);

    const created = portal.submitSingle({
      merchantId: 'm-portal-1',
      legalName: 'Portal Enterprise Inc',
      countryCode: 'US',
      settlementCurrency: 'USDC',
      projectedMonthlyVolumeUsd: 2_000_000,
      requestedTps: 1200,
      kybDocuments: ['business_registration', 'beneficial_ownership', 'pci_attestation'],
      idempotencyKey: 'portal-idem-1',
    });
    expect(created?.tier).toBe('enterprise');

    const batch = portal.submitBatch('portal-batch-1', [
      {
        merchantId: 'm-portal-2',
        legalName: 'Portal Growth Ltd',
        countryCode: 'GB',
        settlementCurrency: 'GBP',
        projectedMonthlyVolumeUsd: 300_000,
        requestedTps: 200,
        kybDocuments: ['business_registration', 'beneficial_ownership'],
        idempotencyKey: 'portal-idem-2',
      },
    ]);
    expect(batch?.succeeded).toBe(1);

    const state = portal.getState();
    expect(state.applications).toHaveLength(2);
    expect(state.lastError).toBeUndefined();
  });
});
