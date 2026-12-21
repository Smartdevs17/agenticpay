/**
 * Batch payout compliance review contract. Provider-specific integrations are
 * injected by the caller; missing evidence is never treated as a pass.
 */
export const COMPLIANCE_REVIEW_FORMAT = 'agenticpay.batch-payout.compliance-review/v1' as const;
export const COMPLIANCE_REVIEW_CATEGORIES = ['kyc', 'aml', 'sanctions'] as const;
export type ComplianceReviewCategory = (typeof COMPLIANCE_REVIEW_CATEGORIES)[number];
export type ComplianceReviewStatus = 'pass' | 'fail' | 'warn' | 'error';
export type ComplianceReviewDecision = 'approve' | 'review' | 'reject';
export interface ComplianceReviewEvidence { checkId: string; category: ComplianceReviewCategory; status: ComplianceReviewStatus; reference?: string; }
export interface ComplianceReviewItem { itemId: string; evidence: ComplianceReviewEvidence[]; }
export interface ComplianceReviewContractResult {
  format: typeof COMPLIANCE_REVIEW_FORMAT;
  batchId: string;
  decision: ComplianceReviewDecision;
  items: Array<{ itemId: string; decision: ComplianceReviewDecision }>;
}
export function decideComplianceReview(statuses: readonly ComplianceReviewStatus[]): ComplianceReviewDecision {
  if (statuses.length !== COMPLIANCE_REVIEW_CATEGORIES.length || statuses.includes('fail')) return 'reject';
  if (statuses.includes('warn') || statuses.includes('error')) return 'review';
  return 'approve';
}
/** Recompute decisions from evidence; caller-supplied decisions are not trusted. */
export function evaluateBatchComplianceReview(batchId: string, items: readonly ComplianceReviewItem[]): ComplianceReviewContractResult {
  if (typeof batchId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(batchId) || items.length < 1 || items.length > 500) throw new Error('invalid compliance review batch');
  const seen = new Set<string>();
  const results = items.map((item) => {
    if (!item || typeof item.itemId !== 'string' || !item.itemId.trim() || seen.has(item.itemId)) throw new Error('invalid or duplicate payout item');
    seen.add(item.itemId);
    const categories = new Set(item.evidence.map((entry) => entry.category));
    if (item.evidence.length !== 3 || COMPLIANCE_REVIEW_CATEGORIES.some((category) => !categories.has(category)) ||
      item.evidence.some((entry) => !['pass', 'fail', 'warn', 'error'].includes(entry.status))) throw new Error(`payout item ${item.itemId} is missing valid KYC, AML or sanctions evidence`);
    return { itemId: item.itemId, decision: decideComplianceReview(item.evidence.map((entry) => entry.status)) };
  });
  const decision: ComplianceReviewDecision = results.some((item) => item.decision === 'reject') ? 'reject'
    : results.some((item) => item.decision === 'review') ? 'review' : 'approve';
  return { format: COMPLIANCE_REVIEW_FORMAT, batchId, decision, items: results };
}
