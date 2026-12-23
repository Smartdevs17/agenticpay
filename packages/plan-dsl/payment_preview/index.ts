/**
 * Payment Preview Plan DSL with Human-in-the-Loop (HITL) Review (#1722).
 *
 * Computes deterministic payment preview quotes (fees, FX conversion, net recipient
 * settlement), evaluates HITL review triggers (high amount, new beneficiary,
 * cross-border corridor, risk score), enforces dual-control reviewer separation,
 * TTL expiry, and emits structured audit/telemetry events.
 */

export type HitlReviewStatus =
  | 'auto_approved'
  | 'pending_review'
  | 'approved'
  | 'rejected'
  | 'expired';

export interface PaymentPreviewRequest {
  readonly previewId: string;
  readonly tenantId: string;
  readonly requesterId: string;
  readonly beneficiaryId: string;
  readonly isNewBeneficiary?: boolean;
  readonly amountMinor: number;
  readonly sourceCurrency: string;
  readonly targetCurrency: string;
  readonly fxRate?: number;
  readonly feeBps?: number;
  readonly riskScore?: number;
  readonly memo?: string;
}

export interface HitlPolicyConfig {
  readonly reviewAmountThresholdMinor: number;
  readonly dualApprovalThresholdMinor: number;
  readonly riskReviewThreshold: number;
  readonly requireReviewForNewBeneficiary: boolean;
  readonly requireReviewForCrossCurrency: boolean;
  readonly reviewTtlMs: number;
  readonly allowSelfApproval: boolean;
}

export interface PaymentPreviewQuote {
  readonly grossAmountMinor: number;
  readonly feeMinor: number;
  readonly netSourceMinor: number;
  readonly fxRate: number;
  readonly estimatedTargetMinor: number;
  readonly sourceCurrency: string;
  readonly targetCurrency: string;
}

export interface HitlReviewDecision {
  readonly reviewerId: string;
  readonly action: 'approve' | 'reject';
  readonly reason: string;
  readonly decidedAtMs: number;
}

export interface PaymentPreviewRecord {
  readonly previewId: string;
  readonly tenantId: string;
  readonly requesterId: string;
  readonly beneficiaryId: string;
  readonly quote: PaymentPreviewQuote;
  readonly status: HitlReviewStatus;
  readonly triggers: readonly string[];
  readonly requiredApprovals: number;
  readonly decisions: readonly HitlReviewDecision[];
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface PaymentPreviewTelemetry {
  readonly type:
    | 'payment_preview.created'
    | 'payment_preview.reviewed'
    | 'payment_preview.expired'
    | 'payment_preview.rejected';
  readonly previewId: string;
  readonly tenantId: string;
  readonly status: HitlReviewStatus;
  readonly triggers?: readonly string[];
  readonly reviewerId?: string;
}

export const DEFAULT_HITL_POLICY: HitlPolicyConfig = {
  reviewAmountThresholdMinor: 100_000, // $1,000.00
  dualApprovalThresholdMinor: 1_000_000, // $10,000.00
  riskReviewThreshold: 50,
  requireReviewForNewBeneficiary: true,
  requireReviewForCrossCurrency: true,
  reviewTtlMs: 15 * 60 * 1000,
  allowSelfApproval: false,
};

export function computePaymentQuote(req: PaymentPreviewRequest): PaymentPreviewQuote {
  if (!Number.isInteger(req.amountMinor) || req.amountMinor <= 0) {
    throw new Error('amountMinor must be a positive integer');
  }
  const sourceCurrency = req.sourceCurrency.trim().toUpperCase();
  const targetCurrency = req.targetCurrency.trim().toUpperCase();
  if (!/^[A-Z]{3,5}$/.test(sourceCurrency) || !/^[A-Z]{3,5}$/.test(targetCurrency)) {
    throw new Error('sourceCurrency and targetCurrency must be valid currency codes');
  }
  const feeBps = req.feeBps ?? 25;
  if (!Number.isFinite(feeBps) || feeBps < 0 || feeBps > 5_000) {
    throw new Error('feeBps must be between 0 and 5000');
  }
  const fxRate = sourceCurrency === targetCurrency ? 1 : (req.fxRate ?? 0);
  if (!Number.isFinite(fxRate) || fxRate <= 0) {
    throw new Error('fxRate must be positive for cross-currency previews');
  }

  const feeMinor = Math.ceil((req.amountMinor * feeBps) / 10_000);
  const netSourceMinor = Math.max(0, req.amountMinor - feeMinor);
  const estimatedTargetMinor = Math.floor(netSourceMinor * fxRate);

  return {
    grossAmountMinor: req.amountMinor,
    feeMinor,
    netSourceMinor,
    fxRate,
    estimatedTargetMinor,
    sourceCurrency,
    targetCurrency,
  };
}

export function evaluateHitlTriggers(
  req: PaymentPreviewRequest,
  policy: HitlPolicyConfig = DEFAULT_HITL_POLICY,
): { triggers: string[]; requiredApprovals: number } {
  const triggers: string[] = [];
  if (req.amountMinor >= policy.reviewAmountThresholdMinor) {
    triggers.push('amount_above_threshold');
  }
  if (req.amountMinor >= policy.dualApprovalThresholdMinor) {
    triggers.push('dual_control_amount');
  }
  if (policy.requireReviewForNewBeneficiary && req.isNewBeneficiary) {
    triggers.push('new_beneficiary');
  }
  if (
    policy.requireReviewForCrossCurrency &&
    req.sourceCurrency.trim().toUpperCase() !== req.targetCurrency.trim().toUpperCase()
  ) {
    triggers.push('cross_currency');
  }
  if ((req.riskScore ?? 0) >= policy.riskReviewThreshold) {
    triggers.push('elevated_risk_score');
  }

  const requiredApprovals =
    req.amountMinor >= policy.dualApprovalThresholdMinor ? 2 : triggers.length > 0 ? 1 : 0;

  return { triggers, requiredApprovals };
}

export class PaymentPreviewHitlEngine {
  private readonly policy: HitlPolicyConfig;
  private readonly clock: () => number;
  private readonly onTelemetry?: (event: PaymentPreviewTelemetry) => void;
  private readonly records = new Map<string, PaymentPreviewRecord>();

  constructor(options: {
    policy?: Partial<HitlPolicyConfig>;
    clock?: () => number;
    onTelemetry?: (event: PaymentPreviewTelemetry) => void;
  } = {}) {
    this.policy = { ...DEFAULT_HITL_POLICY, ...options.policy };
    this.clock = options.clock ?? (() => Date.now());
    this.onTelemetry = options.onTelemetry;
  }

  createPreview(req: PaymentPreviewRequest): PaymentPreviewRecord {
    if (!req.previewId.trim() || !req.tenantId.trim() || !req.requesterId.trim() || !req.beneficiaryId.trim()) {
      throw new Error('previewId, tenantId, requesterId, and beneficiaryId are required');
    }
    if (this.records.has(req.previewId)) {
      throw new Error(`Preview ${req.previewId} already exists`);
    }

    const quote = computePaymentQuote(req);
    const { triggers, requiredApprovals } = evaluateHitlTriggers(req, this.policy);
    const now = this.clock();
    const status: HitlReviewStatus = requiredApprovals === 0 ? 'auto_approved' : 'pending_review';

    const record: PaymentPreviewRecord = {
      previewId: req.previewId,
      tenantId: req.tenantId,
      requesterId: req.requesterId,
      beneficiaryId: req.beneficiaryId,
      quote,
      status,
      triggers,
      requiredApprovals,
      decisions: [],
      createdAtMs: now,
      expiresAtMs: now + this.policy.reviewTtlMs,
    };

    this.records.set(req.previewId, record);
    this.onTelemetry?.({
      type: 'payment_preview.created',
      previewId: record.previewId,
      tenantId: record.tenantId,
      status: record.status,
      triggers: record.triggers,
    });
    return record;
  }

  submitReview(
    previewId: string,
    reviewerId: string,
    action: 'approve' | 'reject',
    reason: string,
  ): PaymentPreviewRecord {
    const existing = this.records.get(previewId);
    if (!existing) {
      throw new Error(`Preview ${previewId} not found`);
    }
    if (!reviewerId.trim() || !reason.trim()) {
      throw new Error('reviewerId and reason are required');
    }
    const now = this.clock();
    if (existing.status === 'pending_review' && now > existing.expiresAtMs) {
      const expired: PaymentPreviewRecord = { ...existing, status: 'expired' };
      this.records.set(previewId, expired);
      this.onTelemetry?.({
        type: 'payment_preview.expired',
        previewId,
        tenantId: expired.tenantId,
        status: 'expired',
      });
      throw new Error(`Preview ${previewId} has expired`);
    }
    if (existing.status !== 'pending_review') {
      throw new Error(`Preview ${previewId} is not pending review (status=${existing.status})`);
    }
    if (!this.policy.allowSelfApproval && reviewerId === existing.requesterId) {
      throw new Error('Requester cannot review their own payment preview');
    }
    if (existing.decisions.some((d) => d.reviewerId === reviewerId)) {
      throw new Error(`Reviewer ${reviewerId} already submitted a decision for ${previewId}`);
    }

    const decisions: HitlReviewDecision[] = [
      ...existing.decisions,
      { reviewerId, action, reason: reason.trim(), decidedAtMs: now },
    ];

    let status: HitlReviewStatus = 'pending_review';
    if (action === 'reject') {
      status = 'rejected';
    } else {
      const approvalCount = decisions.filter((d) => d.action === 'approve').length;
      if (approvalCount >= existing.requiredApprovals) {
        status = 'approved';
      }
    }

    const updated: PaymentPreviewRecord = { ...existing, status, decisions };
    this.records.set(previewId, updated);
    this.onTelemetry?.({
      type: status === 'rejected' ? 'payment_preview.rejected' : 'payment_preview.reviewed',
      previewId,
      tenantId: updated.tenantId,
      status: updated.status,
      reviewerId,
    });
    return updated;
  }

  expireStalePreviews(): PaymentPreviewRecord[] {
    const now = this.clock();
    const expiredList: PaymentPreviewRecord[] = [];
    for (const [id, rec] of this.records.entries()) {
      if (rec.status === 'pending_review' && now > rec.expiresAtMs) {
        const updated: PaymentPreviewRecord = { ...rec, status: 'expired' };
        this.records.set(id, updated);
        expiredList.push(updated);
        this.onTelemetry?.({
          type: 'payment_preview.expired',
          previewId: id,
          tenantId: rec.tenantId,
          status: 'expired',
        });
      }
    }
    return expiredList;
  }

  getPreview(previewId: string): PaymentPreviewRecord | undefined {
    return this.records.get(previewId);
  }

  listPending(tenantId?: string): PaymentPreviewRecord[] {
    return [...this.records.values()].filter(
      (r) => r.status === 'pending_review' && (!tenantId || r.tenantId === tenantId),
    );
  }
}
