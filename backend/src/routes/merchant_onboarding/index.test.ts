import { describe, expect, it } from 'vitest';
import {
  MerchantOnboardingRouter,
  classifyOnboardingTier,
  type OnboardingTelemetryEvent,
} from './index';

describe('MerchantOnboardingRouter', () => {
  it('provisions enterprise tier with dedicated shard and enforces idempotency', () => {
    const events: OnboardingTelemetryEvent[] = [];
    let clock = 1_700_000_000_000;
    const router = new MerchantOnboardingRouter({
      now: () => clock,
      observability: { onEvent: (ev) => events.push(ev) },
    });

    const payload = {
      tenantId: 'tenant-hv-01',
      merchantId: 'merch-enterprise-1',
      legalName: 'Apex Global Payments LLC',
      countryCode: 'US',
      settlementCurrency: 'USDC',
      projectedMonthlyVolumeUsd: 2_500_000,
      requestedTps: 1500,
      kybDocuments: ['business_registration', 'beneficial_ownership', 'pci_attestation'],
      idempotencyKey: 'idem-ent-001',
      correlationId: 'corr-100',
    };

    const first = router.submitOnboarding(payload);
    expect(first.status).toBe(201);
    expect(first.replayed).toBe(false);
    expect(first.data?.tier).toBe('enterprise');
    expect(first.data?.quota.dedicatedShard).toBe(true);
    expect(first.data?.quota.maxTps).toBe(1500);
    expect(first.data?.status).toBe('kyb_pending');

    clock += 1000;
    const replay = router.submitOnboarding(payload);
    expect(replay.status).toBe(201);
    expect(replay.replayed).toBe(true);
    expect(replay.data?.applicationId).toBe(first.data?.applicationId);

    const conflict = router.submitOnboarding({
      ...payload,
      requestedTps: 2000,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');

    const approved = router.approveOnboarding(first.data!.applicationId, 'ops-reviewer-7');
    expect(approved.status).toBe(200);
    expect(approved.data?.status).toBe('approved');
    expect(approved.data?.approvedBy).toBe('ops-reviewer-7');

    const metrics = router.getMetrics();
    expect(metrics.totalSubmitted).toBe(1);
    expect(metrics.totalReplayed).toBe(1);
    expect(metrics.totalConflicts).toBe(1);
    expect(metrics.totalApproved).toBe(1);
    expect(metrics.byTier.enterprise).toBe(1);
    expect(events.map((e) => e.event)).toEqual([
      'merchant_onboarding.submitted',
      'merchant_onboarding.replayed',
      'merchant_onboarding.conflict',
      'merchant_onboarding.approved',
    ]);
  });

  it('fails closed on compliance, sanctions, and missing enterprise KYB documents', () => {
    const router = new MerchantOnboardingRouter({ now: () => 1_700_000_000_000 });

    const rejected = router.submitOnboarding({
      tenantId: 'tenant-hv-02',
      merchantId: 'merch-blocked-1',
      legalName: 'Restricted Corp',
      countryCode: 'KP',
      settlementCurrency: 'USD',
      projectedMonthlyVolumeUsd: 1_500_000,
      requestedTps: 600,
      kybDocuments: ['business_registration'],
      idempotencyKey: 'idem-blocked-1',
      sanctionsHit: true,
    });

    expect(rejected.status).toBe(422);
    expect(rejected.code).toBe('COMPLIANCE_REJECTED');
    expect(rejected.details).toContain('sanctions_match_blocked');
    expect(rejected.details).toContain('blocked_jurisdiction:KP');
    expect(rejected.details).toContain('missing_kyb_document:beneficial_ownership');
    expect(rejected.details).toContain('missing_kyb_document:pci_attestation');

    const cannotApprove = router.approveOnboarding(rejected.data!.applicationId, 'reviewer-1');
    expect(cannotApprove.status).toBe(409);
    expect(cannotApprove.code).toBe('CANNOT_APPROVE_REJECTED');
  });

  it('supports high-volume batch onboarding with 207 partial-success isolation and tenant boundary checks', () => {
    const router = new MerchantOnboardingRouter({
      now: () => 1_700_000_000_000,
      maxBatchSize: 10,
    });

    const batch = router.submitBatchOnboarding({
      tenantId: 'tenant-platform-9',
      batchId: 'batch-2026-01',
      correlationId: 'corr-batch-1',
      merchants: [
        {
          tenantId: 'tenant-platform-9',
          merchantId: 'sub-1',
          legalName: 'Sub Merchant One',
          countryCode: 'US',
          settlementCurrency: 'USDC',
          projectedMonthlyVolumeUsd: 250_000,
          requestedTps: 300,
          kybDocuments: ['business_registration', 'beneficial_ownership'],
          idempotencyKey: 'batch-idem-1',
        },
        {
          tenantId: 'other-tenant',
          merchantId: 'sub-cross-tenant',
          legalName: 'Cross Tenant Rogue',
          countryCode: 'US',
          settlementCurrency: 'USDC',
          projectedMonthlyVolumeUsd: 50_000,
          requestedTps: 50,
          kybDocuments: ['business_registration', 'beneficial_ownership'],
          idempotencyKey: 'batch-idem-2',
        },
      ],
    });

    expect(batch.status).toBe(207);
    expect(batch.code).toBe('BATCH_PARTIAL_SUCCESS');
    expect(batch.data?.succeeded).toBe(1);
    expect(batch.data?.failed).toBe(1);
    expect(batch.data?.results[0]?.tier).toBe('growth');
    expect(batch.data?.results[1]?.code).toBe('TENANT_MISMATCH');
    expect(classifyOnboardingTier(50_000, 40)).toBe('standard');
  });
});
