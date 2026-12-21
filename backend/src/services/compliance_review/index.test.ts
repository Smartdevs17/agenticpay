import { describe, expect, it } from 'vitest';
import { ComplianceReviewError, createComplianceReviewManifest, createComplianceReviewMetrics, resolveComplianceReviewDecision, type ComplianceReviewCheck } from './index.js';

const item = { id: 'payout-1', recipientId: 'recipient-1', amountMinor: '2500' };
function checks(statuses: ['pass' | 'fail' | 'warn', 'pass' | 'fail' | 'warn', 'pass' | 'fail' | 'warn']): ComplianceReviewCheck[] {
  return (['kyc', 'aml', 'sanctions'] as const).map((category, index) => ({ id: `${category}-check`, category, run: () => ({ status: statuses[index] }) }));
}
describe('compliance review manifest', () => {
  it('resolves fail-closed decisions', () => {
    expect(resolveComplianceReviewDecision(['pass', 'pass', 'pass'])).toBe('approve');
    expect(resolveComplianceReviewDecision(['pass', 'warn', 'pass'])).toBe('review');
    expect(resolveComplianceReviewDecision(['pass', 'error', 'pass'])).toBe('review');
    expect(resolveComplianceReviewDecision(['pass', 'fail', 'warn'])).toBe('reject');
    expect(resolveComplianceReviewDecision([])).toBe('reject');
  });
  it('creates a digest-bearing manifest with one KYC, AML and sanctions result per item', async () => {
    const events: string[] = [];
    const metrics = createComplianceReviewMetrics();
    const manifest = await createComplianceReviewManifest({ batchId: 'batch-1', items: [item], checks: checks(['pass', 'pass', 'pass']), now: () => 1_800_000_000_000, metrics, onEvent: (event) => events.push(event.type) });
    expect(manifest.decision).toBe('approve');
    expect(manifest.items[0].checks.map((check) => check.category)).toEqual(['kyc', 'aml', 'sanctions']);
    expect(manifest.counts).toMatchObject({ approve: 1, review: 0, reject: 0, checks: 3, errors: 0 });
    expect(manifest.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(metrics).toMatchObject({ runs: 1, approved: 1 });
    expect(events).toEqual(['compliance_review.started', 'compliance_review.completed']);
  });
  it('rejects the whole batch when any payout item fails a mandatory check', async () => {
    const manifest = await createComplianceReviewManifest({ batchId: 'batch-2', items: [item, { ...item, id: 'payout-2' }], checks: checks(['pass', 'fail', 'pass']) });
    expect(manifest.decision).toBe('reject');
    expect(manifest.counts.reject).toBe(2);
  });
  it('routes warnings and provider failures to manual review', async () => {
    const broken = checks(['pass', 'pass', 'pass']);
    broken[2] = { id: 'sanctions-check', category: 'sanctions', run: () => { throw new Error('provider unavailable'); } };
    const manifest = await createComplianceReviewManifest({ batchId: 'batch-3', items: [item], checks: broken });
    expect(manifest.decision).toBe('review');
    expect(manifest.items[0].checks[2]).toMatchObject({ status: 'error', error: 'provider unavailable' });
    expect(manifest.counts.errors).toBe(1);
  });
  it('times out slow checks and never approves them', async () => {
    const slow = checks(['pass', 'pass', 'pass']);
    slow[0] = { id: 'kyc-check', category: 'kyc', timeoutMs: 5, run: () => new Promise(() => {}) };
    const manifest = await createComplianceReviewManifest({ batchId: 'batch-4', items: [item], checks: slow });
    expect(manifest.decision).toBe('review');
    expect(manifest.items[0].checks[0].status).toBe('error');
  });
  it('rejects malformed batches, duplicate items, invalid amounts and incomplete manifests', async () => {
    await expect(createComplianceReviewManifest({ batchId: '', items: [item], checks: checks(['pass', 'pass', 'pass']) })).rejects.toBeInstanceOf(ComplianceReviewError);
    await expect(createComplianceReviewManifest({ batchId: 'batch-5', items: [item, item], checks: checks(['pass', 'pass', 'pass']) })).rejects.toMatchObject({ code: 'INVALID_BATCH' });
    await expect(createComplianceReviewManifest({ batchId: 'batch-6', items: [{ ...item, amountMinor: '0' }], checks: checks(['pass', 'pass', 'pass']) })).rejects.toMatchObject({ code: 'INVALID_BATCH' });
    await expect(createComplianceReviewManifest({ batchId: 'batch-7', items: [item], checks: checks(['pass', 'pass', 'pass']).slice(0, 2) })).rejects.toMatchObject({ code: 'INVALID_CHECK_MANIFEST' });
  });
  it('rejects duplicate check identifiers', async () => {
    const duplicate = checks(['pass', 'pass', 'pass']);
    duplicate[1] = { ...duplicate[0], category: 'aml' };
    await expect(createComplianceReviewManifest({ batchId: 'batch-8', items: [item], checks: duplicate })).rejects.toMatchObject({ code: 'INVALID_CHECK_MANIFEST' });
  });
});
