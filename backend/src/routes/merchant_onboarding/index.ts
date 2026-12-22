/**
 * High-volume tenant merchant onboarding routes & controller (Issue #1725).
 *
 * Provides idempotent single and batch sub-merchant onboarding with
 * automatic tier & throughput quota provisioning, fail-closed KYB/compliance
 * gates, and structured observability hooks.
 */

export type OnboardingTier = 'standard' | 'growth' | 'enterprise';

export type OnboardingStatus =
  | 'submitted'
  | 'kyb_pending'
  | 'approved'
  | 'rejected'
  | 'suspended';

export interface ThroughputQuota {
  readonly maxTps: number;
  readonly burstTps: number;
  readonly dailySettlementUsd: number;
  readonly dedicatedShard: boolean;
  readonly webhookConcurrency: number;
}

export interface MerchantOnboardingRequest {
  readonly tenantId: string;
  readonly merchantId: string;
  readonly legalName: string;
  readonly countryCode: string;
  readonly settlementCurrency: string;
  readonly projectedMonthlyVolumeUsd: number;
  readonly requestedTps: number;
  readonly kybDocuments: readonly string[];
  readonly idempotencyKey: string;
  readonly correlationId?: string;
  readonly sanctionsHit?: boolean;
}

export interface BatchOnboardingRequest {
  readonly tenantId: string;
  readonly batchId: string;
  readonly correlationId?: string;
  readonly merchants: readonly MerchantOnboardingRequest[];
}

export interface MerchantOnboardingRecord {
  readonly applicationId: string;
  readonly tenantId: string;
  readonly merchantId: string;
  readonly legalName: string;
  readonly countryCode: string;
  readonly settlementCurrency: string;
  readonly tier: OnboardingTier;
  readonly status: OnboardingStatus;
  readonly quota: ThroughputQuota;
  readonly idempotencyKey: string;
  readonly payloadFingerprint: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly approvedBy?: string;
  readonly rejectionReasons: readonly string[];
}

export interface RouteResponse<T> {
  readonly status: number;
  readonly code: string;
  readonly replayed?: boolean;
  readonly data?: T;
  readonly error?: string;
  readonly details?: readonly string[];
}

export interface BatchOnboardingItemResult {
  readonly merchantId: string;
  readonly status: number;
  readonly code: string;
  readonly applicationId?: string;
  readonly tier?: OnboardingTier;
  readonly error?: string;
}

export interface BatchOnboardingSummary {
  readonly batchId: string;
  readonly tenantId: string;
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly results: readonly BatchOnboardingItemResult[];
}

export interface OnboardingTelemetryEvent {
  readonly event:
    | 'merchant_onboarding.submitted'
    | 'merchant_onboarding.replayed'
    | 'merchant_onboarding.conflict'
    | 'merchant_onboarding.compliance_rejected'
    | 'merchant_onboarding.approved'
    | 'merchant_onboarding.batch_processed';
  readonly timestampMs: number;
  readonly tenantId: string;
  readonly merchantId?: string;
  readonly applicationId?: string;
  readonly tier?: OnboardingTier;
  readonly correlationId?: string;
  readonly detail?: Record<string, string | number | boolean>;
}

export interface OnboardingObservabilityHook {
  onEvent(event: OnboardingTelemetryEvent): void;
}

export interface MerchantOnboardingMetrics {
  readonly totalSubmitted: number;
  readonly totalReplayed: number;
  readonly totalConflicts: number;
  readonly totalComplianceRejected: number;
  readonly totalApproved: number;
  readonly totalBatches: number;
  readonly byTier: Readonly<Record<OnboardingTier, number>>;
}

export interface MerchantOnboardingOptions {
  readonly now?: () => number;
  readonly maxBatchSize?: number;
  readonly blockedCountries?: readonly string[];
  readonly requiredKybDocuments?: readonly string[];
  readonly observability?: OnboardingObservabilityHook;
}

const DEFAULT_BLOCKED_COUNTRIES = new Set(['KP', 'IR', 'SY', 'CU']);
const DEFAULT_REQUIRED_DOCS = ['business_registration', 'beneficial_ownership'];
const ENTERPRISE_REQUIRED_DOCS = [
  'business_registration',
  'beneficial_ownership',
  'pci_attestation',
];

function computeFingerprint(input: MerchantOnboardingRequest): string {
  const canonical = [
    input.tenantId.trim(),
    input.merchantId.trim(),
    input.legalName.trim(),
    input.countryCode.trim().toUpperCase(),
    input.settlementCurrency.trim().toUpperCase(),
    String(input.projectedMonthlyVolumeUsd),
    String(input.requestedTps),
    [...input.kybDocuments].map((d) => d.trim().toLowerCase()).sort().join(','),
    String(Boolean(input.sanctionsHit)),
  ].join('|');

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < canonical.length; i += 1) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function classifyOnboardingTier(
  projectedMonthlyVolumeUsd: number,
  requestedTps: number,
): OnboardingTier {
  if (projectedMonthlyVolumeUsd >= 1_000_000 || requestedTps >= 500) {
    return 'enterprise';
  }
  if (projectedMonthlyVolumeUsd >= 100_000 || requestedTps >= 100) {
    return 'growth';
  }
  return 'standard';
}

export function provisionQuotaForTier(
  tier: OnboardingTier,
  requestedTps: number,
): ThroughputQuota {
  switch (tier) {
    case 'enterprise': {
      const maxTps = Math.max(1000, Math.min(requestedTps, 10_000));
      return {
        maxTps,
        burstTps: Math.round(maxTps * 1.5),
        dailySettlementUsd: 5_000_000,
        dedicatedShard: true,
        webhookConcurrency: 64,
      };
    }
    case 'growth': {
      const maxTps = Math.max(250, Math.min(requestedTps, 999));
      return {
        maxTps,
        burstTps: Math.round(maxTps * 1.4),
        dailySettlementUsd: 500_000,
        dedicatedShard: false,
        webhookConcurrency: 24,
      };
    }
    case 'standard':
    default: {
      const maxTps = Math.max(50, Math.min(requestedTps, 249));
      return {
        maxTps,
        burstTps: Math.round(maxTps * 1.25),
        dailySettlementUsd: 50_000,
        dedicatedShard: false,
        webhookConcurrency: 8,
      };
    }
  }
}

export class MerchantOnboardingRouter {
  private readonly now: () => number;
  private readonly maxBatchSize: number;
  private readonly blockedCountries: Set<string>;
  private readonly requiredKybDocuments: readonly string[];
  private readonly observability?: OnboardingObservabilityHook;

  private readonly byApplicationId = new Map<string, MerchantOnboardingRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();
  private sequence = 0;

  private totalSubmitted = 0;
  private totalReplayed = 0;
  private totalConflicts = 0;
  private totalComplianceRejected = 0;
  private totalApproved = 0;
  private totalBatches = 0;
  private readonly byTier: Record<OnboardingTier, number> = {
    standard: 0,
    growth: 0,
    enterprise: 0,
  };

  constructor(options: MerchantOnboardingOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxBatchSize = options.maxBatchSize ?? 100;
    this.blockedCountries = new Set(
      (options.blockedCountries ?? Array.from(DEFAULT_BLOCKED_COUNTRIES)).map((c) =>
        c.trim().toUpperCase(),
      ),
    );
    this.requiredKybDocuments = options.requiredKybDocuments ?? DEFAULT_REQUIRED_DOCS;
    this.observability = options.observability;
  }

  private emit(event: OnboardingTelemetryEvent): void {
    this.observability?.onEvent(event);
  }

  private validateInput(req: MerchantOnboardingRequest): string[] {
    const errors: string[] = [];
    if (!req.tenantId || !req.tenantId.trim()) errors.push('tenantId is required');
    if (!req.merchantId || !req.merchantId.trim()) errors.push('merchantId is required');
    if (!req.legalName || !req.legalName.trim()) errors.push('legalName is required');
    if (!req.countryCode || req.countryCode.trim().length !== 2) {
      errors.push('countryCode must be a 2-letter ISO code');
    }
    if (!req.settlementCurrency || req.settlementCurrency.trim().length < 3) {
      errors.push('settlementCurrency must be a valid currency code');
    }
    if (!Number.isFinite(req.projectedMonthlyVolumeUsd) || req.projectedMonthlyVolumeUsd < 0) {
      errors.push('projectedMonthlyVolumeUsd must be a non-negative finite number');
    }
    if (!Number.isFinite(req.requestedTps) || req.requestedTps <= 0) {
      errors.push('requestedTps must be a positive finite number');
    }
    if (!req.idempotencyKey || !req.idempotencyKey.trim()) {
      errors.push('idempotencyKey is required');
    }
    return errors;
  }

  submitOnboarding(request: MerchantOnboardingRequest): RouteResponse<MerchantOnboardingRecord> {
    const validationErrors = this.validateInput(request);
    if (validationErrors.length > 0) {
      return {
        status: 400,
        code: 'INVALID_REQUEST',
        error: 'Merchant onboarding payload failed validation',
        details: validationErrors,
      };
    }

    const scopedKey = `${request.tenantId.trim()}::${request.idempotencyKey.trim()}`;
    const fingerprint = computeFingerprint(request);
    const existingAppId = this.byIdempotencyKey.get(scopedKey);
    const nowMs = this.now();

    if (existingAppId) {
      const existing = this.byApplicationId.get(existingAppId);
      if (existing) {
        if (existing.payloadFingerprint !== fingerprint) {
          this.totalConflicts += 1;
          this.emit({
            event: 'merchant_onboarding.conflict',
            timestampMs: nowMs,
            tenantId: request.tenantId,
            merchantId: request.merchantId,
            applicationId: existing.applicationId,
            correlationId: request.correlationId,
          });
          return {
            status: 409,
            code: 'IDEMPOTENCY_CONFLICT',
            error: 'Idempotency key was already used with a different onboarding payload',
          };
        }

        this.totalReplayed += 1;
        this.emit({
          event: 'merchant_onboarding.replayed',
          timestampMs: nowMs,
          tenantId: existing.tenantId,
          merchantId: existing.merchantId,
          applicationId: existing.applicationId,
          tier: existing.tier,
          correlationId: request.correlationId,
        });
        return {
          status: existing.status === 'rejected' ? 422 : 201,
          code: existing.status === 'rejected' ? 'COMPLIANCE_REJECTED' : 'ONBOARDING_CREATED',
          replayed: true,
          data: existing,
        };
      }
    }

    const tier = classifyOnboardingTier(
      request.projectedMonthlyVolumeUsd,
      request.requestedTps,
    );
    const quota = provisionQuotaForTier(tier, request.requestedTps);

    const countryUpper = request.countryCode.trim().toUpperCase();
    const providedDocs = new Set(request.kybDocuments.map((d) => d.trim().toLowerCase()));
    const requiredDocs =
      tier === 'enterprise' ? ENTERPRISE_REQUIRED_DOCS : this.requiredKybDocuments;

    const rejectionReasons: string[] = [];
    if (request.sanctionsHit) {
      rejectionReasons.push('sanctions_match_blocked');
    }
    if (this.blockedCountries.has(countryUpper)) {
      rejectionReasons.push(`blocked_jurisdiction:${countryUpper}`);
    }
    for (const doc of requiredDocs) {
      if (!providedDocs.has(doc.toLowerCase())) {
        rejectionReasons.push(`missing_kyb_document:${doc}`);
      }
    }

    this.sequence += 1;
    const applicationId = `onb_${tier}_${String(this.sequence).padStart(6, '0')}`;
    const isRejected = rejectionReasons.length > 0;

    const record: MerchantOnboardingRecord = {
      applicationId,
      tenantId: request.tenantId.trim(),
      merchantId: request.merchantId.trim(),
      legalName: request.legalName.trim(),
      countryCode: countryUpper,
      settlementCurrency: request.settlementCurrency.trim().toUpperCase(),
      tier,
      status: isRejected ? 'rejected' : 'kyb_pending',
      quota,
      idempotencyKey: request.idempotencyKey.trim(),
      payloadFingerprint: fingerprint,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      rejectionReasons,
    };

    this.byApplicationId.set(applicationId, record);
    this.byIdempotencyKey.set(scopedKey, applicationId);
    this.totalSubmitted += 1;
    this.byTier[tier] += 1;

    if (isRejected) {
      this.totalComplianceRejected += 1;
      this.emit({
        event: 'merchant_onboarding.compliance_rejected',
        timestampMs: nowMs,
        tenantId: record.tenantId,
        merchantId: record.merchantId,
        applicationId: record.applicationId,
        tier: record.tier,
        correlationId: request.correlationId,
        detail: { reasonCount: rejectionReasons.length },
      });
      return {
        status: 422,
        code: 'COMPLIANCE_REJECTED',
        error: 'Merchant failed mandatory compliance and KYB gates',
        details: rejectionReasons,
        data: record,
      };
    }

    this.emit({
      event: 'merchant_onboarding.submitted',
      timestampMs: nowMs,
      tenantId: record.tenantId,
      merchantId: record.merchantId,
      applicationId: record.applicationId,
      tier: record.tier,
      correlationId: request.correlationId,
      detail: {
        maxTps: quota.maxTps,
        dedicatedShard: quota.dedicatedShard,
      },
    });

    return {
      status: 201,
      code: 'ONBOARDING_CREATED',
      replayed: false,
      data: record,
    };
  }

  submitBatchOnboarding(request: BatchOnboardingRequest): RouteResponse<BatchOnboardingSummary> {
    if (!request.tenantId || !request.tenantId.trim() || !request.batchId || !request.batchId.trim()) {
      return {
        status: 400,
        code: 'INVALID_BATCH',
        error: 'tenantId and batchId are required for batch onboarding',
      };
    }

    if (!Array.isArray(request.merchants) || request.merchants.length === 0) {
      return {
        status: 400,
        code: 'EMPTY_BATCH',
        error: 'Batch must contain at least one merchant',
      };
    }

    if (request.merchants.length > this.maxBatchSize) {
      return {
        status: 413,
        code: 'BATCH_TOO_LARGE',
        error: `Batch exceeds maximum size of ${this.maxBatchSize} merchants`,
      };
    }

    const results: BatchOnboardingItemResult[] = [];
    let succeeded = 0;
    let failed = 0;

    for (const item of request.merchants) {
      if (item.tenantId.trim() !== request.tenantId.trim()) {
        failed += 1;
        results.push({
          merchantId: item.merchantId,
          status: 403,
          code: 'TENANT_MISMATCH',
          error: 'Sub-merchant tenantId does not match batch tenantId',
        });
        continue;
      }

      const res = this.submitOnboarding({
        ...item,
        correlationId: item.correlationId ?? request.correlationId,
      });
      if (res.status >= 200 && res.status < 300 && res.data) {
        succeeded += 1;
        results.push({
          merchantId: item.merchantId,
          status: res.status,
          code: res.code,
          applicationId: res.data.applicationId,
          tier: res.data.tier,
        });
      } else {
        failed += 1;
        results.push({
          merchantId: item.merchantId,
          status: res.status,
          code: res.code,
          applicationId: res.data?.applicationId,
          error: res.error,
        });
      }
    }

    this.totalBatches += 1;
    const summary: BatchOnboardingSummary = {
      batchId: request.batchId.trim(),
      tenantId: request.tenantId.trim(),
      total: request.merchants.length,
      succeeded,
      failed,
      results,
    };

    this.emit({
      event: 'merchant_onboarding.batch_processed',
      timestampMs: this.now(),
      tenantId: summary.tenantId,
      correlationId: request.correlationId,
      detail: {
        total: summary.total,
        succeeded: summary.succeeded,
        failed: summary.failed,
      },
    });

    const status = failed === 0 ? 200 : succeeded > 0 ? 207 : 422;
    const code =
      failed === 0
        ? 'BATCH_COMPLETED'
        : succeeded > 0
          ? 'BATCH_PARTIAL_SUCCESS'
          : 'BATCH_REJECTED';

    return {
      status,
      code,
      data: summary,
    };
  }

  approveOnboarding(
    applicationId: string,
    reviewerId: string,
    correlationId?: string,
  ): RouteResponse<MerchantOnboardingRecord> {
    const existing = this.byApplicationId.get(applicationId);
    if (!existing) {
      return {
        status: 404,
        code: 'APPLICATION_NOT_FOUND',
        error: `Onboarding application ${applicationId} not found`,
      };
    }

    if (!reviewerId || !reviewerId.trim()) {
      return {
        status: 400,
        code: 'INVALID_REVIEWER',
        error: 'reviewerId is required',
      };
    }

    if (existing.status === 'rejected') {
      return {
        status: 409,
        code: 'CANNOT_APPROVE_REJECTED',
        error: 'Rejected applications cannot be approved without a new compliant submission',
      };
    }

    if (existing.status === 'approved') {
      return {
        status: 200,
        code: 'ALREADY_APPROVED',
        replayed: true,
        data: existing,
      };
    }

    const updated: MerchantOnboardingRecord = {
      ...existing,
      status: 'approved',
      approvedBy: reviewerId.trim(),
      updatedAtMs: this.now(),
    };
    this.byApplicationId.set(applicationId, updated);
    this.totalApproved += 1;

    this.emit({
      event: 'merchant_onboarding.approved',
      timestampMs: updated.updatedAtMs,
      tenantId: updated.tenantId,
      merchantId: updated.merchantId,
      applicationId: updated.applicationId,
      tier: updated.tier,
      correlationId,
    });

    return {
      status: 200,
      code: 'ONBOARDING_APPROVED',
      data: updated,
    };
  }

  getApplication(applicationId: string): MerchantOnboardingRecord | undefined {
    return this.byApplicationId.get(applicationId);
  }

  listApplications(filter?: {
    tenantId?: string;
    tier?: OnboardingTier;
    status?: OnboardingStatus;
  }): readonly MerchantOnboardingRecord[] {
    const all = Array.from(this.byApplicationId.values());
    if (!filter) return all;
    return all.filter((rec) => {
      if (filter.tenantId && rec.tenantId !== filter.tenantId) return false;
      if (filter.tier && rec.tier !== filter.tier) return false;
      if (filter.status && rec.status !== filter.status) return false;
      return true;
    });
  }

  getMetrics(): MerchantOnboardingMetrics {
    return {
      totalSubmitted: this.totalSubmitted,
      totalReplayed: this.totalReplayed,
      totalConflicts: this.totalConflicts,
      totalComplianceRejected: this.totalComplianceRejected,
      totalApproved: this.totalApproved,
      totalBatches: this.totalBatches,
      byTier: { ...this.byTier },
    };
  }
}
