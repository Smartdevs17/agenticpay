/**
 * Developer Portal Merchant Onboarding workflow controller (Issue #1725).
 *
 * Wraps the high-volume onboarding router for UI form pre-validation,
 * tier/quota previews, checklist tracking, and batch submission state.
 */

import {
  MerchantOnboardingRouter,
  classifyOnboardingTier,
  provisionQuotaForTier,
  type BatchOnboardingSummary,
  type MerchantOnboardingRecord,
  type MerchantOnboardingRequest,
  type OnboardingTier,
  type ThroughputQuota,
} from '../../backend/src/routes/merchant_onboarding/index';

export interface OnboardingChecklistItem {
  readonly id: string;
  readonly label: string;
  readonly required: boolean;
  readonly completed: boolean;
}

export interface TierPreview {
  readonly tier: OnboardingTier;
  readonly quota: ThroughputQuota;
  readonly checklist: readonly OnboardingChecklistItem[];
  readonly readyToSubmit: boolean;
}

export interface PortalOnboardingState {
  readonly tenantId: string;
  readonly applications: readonly MerchantOnboardingRecord[];
  readonly lastBatch?: BatchOnboardingSummary;
  readonly lastError?: string;
}

export class MerchantOnboardingPortalController {
  private readonly router: MerchantOnboardingRouter;
  private readonly tenantId: string;
  private lastBatch?: BatchOnboardingSummary;
  private lastError?: string;

  constructor(tenantId: string, router: MerchantOnboardingRouter) {
    this.tenantId = tenantId.trim();
    this.router = router;
  }

  previewTier(
    projectedMonthlyVolumeUsd: number,
    requestedTps: number,
    uploadedDocuments: readonly string[],
  ): TierPreview {
    const tier = classifyOnboardingTier(projectedMonthlyVolumeUsd, requestedTps);
    const quota = provisionQuotaForTier(tier, requestedTps);
    const uploaded = new Set(uploadedDocuments.map((d) => d.trim().toLowerCase()));

    const requiredIds =
      tier === 'enterprise'
        ? ['business_registration', 'beneficial_ownership', 'pci_attestation']
        : ['business_registration', 'beneficial_ownership'];

    const labels: Record<string, string> = {
      business_registration: 'Business Registration Certificate',
      beneficial_ownership: 'Beneficial Ownership Declaration (UBO)',
      pci_attestation: 'PCI DSS Attestation of Compliance',
    };

    const checklist: OnboardingChecklistItem[] = requiredIds.map((id) => ({
      id,
      label: labels[id] ?? id,
      required: true,
      completed: uploaded.has(id),
    }));

    return {
      tier,
      quota,
      checklist,
      readyToSubmit: checklist.every((item) => !item.required || item.completed),
    };
  }

  submitSingle(
    request: Omit<MerchantOnboardingRequest, 'tenantId'>,
  ): MerchantOnboardingRecord | undefined {
    const response = this.router.submitOnboarding({
      ...request,
      tenantId: this.tenantId,
    });
    if (response.status >= 200 && response.status < 300 && response.data) {
      this.lastError = undefined;
      return response.data;
    }
    this.lastError = response.error ?? response.code;
    return undefined;
  }

  submitBatch(
    batchId: string,
    merchants: readonly Omit<MerchantOnboardingRequest, 'tenantId'>[],
  ): BatchOnboardingSummary | undefined {
    const response = this.router.submitBatchOnboarding({
      tenantId: this.tenantId,
      batchId,
      merchants: merchants.map((m) => ({ ...m, tenantId: this.tenantId })),
    });
    if (response.data) {
      this.lastBatch = response.data;
      this.lastError = response.data.failed > 0 ? `${response.data.failed} merchant(s) failed onboarding` : undefined;
      return response.data;
    }
    this.lastError = response.error ?? response.code;
    return undefined;
  }

  getState(): PortalOnboardingState {
    return {
      tenantId: this.tenantId,
      applications: this.router.listApplications({ tenantId: this.tenantId }),
      lastBatch: this.lastBatch,
      lastError: this.lastError,
    };
  }
}
