import { describe, expect, it } from 'vitest';
import { decideComplianceReview, evaluateBatchComplianceReview } from './compliance_review';
const clean = [
  { checkId: 'kyc', category: 'kyc' as const, status: 'pass' as const },
  { checkId: 'aml', category: 'aml' as const, status: 'pass' as const },
  { checkId: 'sanctions', category: 'sanctions' as const, status: 'pass' as const },
];
describe('batch payout compliance review contract', () => {
  it('fails closed for incomplete evidence', () => {
    expect(decideComplianceReview(['pass', 'pass'])).toBe('reject');
    expect(() => evaluateBatchComplianceReview('batch-1', [{ itemId: 'item-1', evidence: [clean[0]] }])).toThrow(/missing valid/);
  });
  it('approves complete clean evidence', () => {
    expect(evaluateBatchComplianceReview('batch-2', [{ itemId: 'item-2', evidence: clean }])).toMatchObject({ decision: 'approve', format: 'agenticpay.batch-payout.compliance-review/v1' });
  });
  it('routes warnings to review and rejects a batch containing a failed item', () => {
    const review = evaluateBatchComplianceReview('batch-3', [{ itemId: 'item-3', evidence: [clean[0], { ...clean[1], status: 'warn' }, clean[2]] }]);
    expect(review.decision).toBe('review');
    const rejected = evaluateBatchComplianceReview('batch-4', [
      { itemId: 'item-4', evidence: clean },
      { itemId: 'item-5', evidence: [clean[0], { ...clean[1], status: 'fail' }, clean[2]] },
    ]);
    expect(rejected.decision).toBe('reject');
  });
  it('rejects duplicate items and duplicate categories', () => {
    expect(() => evaluateBatchComplianceReview('batch-5', [{ itemId: 'same', evidence: clean }, { itemId: 'same', evidence: clean }])).toThrow(/duplicate/);
    expect(() => evaluateBatchComplianceReview('batch-6', [{ itemId: 'item-6', evidence: [clean[0], clean[1], { ...clean[2], category: 'aml' }] }])).toThrow(/missing valid/);
  });
});
