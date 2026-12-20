import { describe, expect, it } from 'vitest';
import {
  PortalDecisionLogError,
  buildAnalystDecisionLogQuery,
  filterDecisionsByResidencyScope,
  summarizeJurisdictionalQueue,
} from './analyst_decision_log.js';
import type { AnalystDecisionRecord } from '../../backend/src/webhooks/analyst_decision_log/index.js';

function makeRecord(
  overrides: Partial<AnalystDecisionRecord> = {},
): AnalystDecisionRecord {
  return {
    decisionId: 'dec_1',
    caseId: 'case_1',
    orgId: 'org_1',
    country: 'DE',
    residencyPartition: 'EU',
    complianceQueue: 'eu-aml-desk',
    retentionUntilMs: Date.UTC(2033, 0, 1),
    outcome: 'escalated',
    severity: 'high',
    rationale: 'Flagged <script>alert(1)</script> pattern',
    primaryAnalystId: 'analyst_1',
    primaryAnalystEmail: 'alice@agenticpay.io',
    secondaryAnalystId: null,
    status: 'pending_second_signoff',
    createdAt: Date.UTC(2026, 0, 1),
    updatedAt: Date.UTC(2026, 0, 1),
    sequence: 1,
    previousHash: '0'.repeat(64),
    entryHash: 'a'.repeat(64),
    ...overrides,
  };
}

describe('developer portal analyst decision log presenter (#1755)', () => {
  it('enforces residency boundaries, masks PII emails, and escapes HTML in rationale', () => {
    const records = [
      makeRecord({ decisionId: 'dec_eu', residencyPartition: 'EU' }),
      makeRecord({
        decisionId: 'dec_us',
        country: 'US',
        residencyPartition: 'US',
        complianceQueue: 'us-fincen-desk',
        status: 'finalized',
        outcome: 'approved',
      }),
    ];

    const logs: string[] = [];
    const euItems = filterDecisionsByResidencyScope(records, ['EU'], {
      partition: 'EU',
      log: (line) => logs.push(line),
    });
    expect(euItems).toHaveLength(1);
    expect(euItems[0].decisionId).toBe('dec_eu');
    expect(euItems[0].maskedAnalystEmail).toBe('a***@agenticpay.io');
    expect(euItems[0].safeRationale).toBe(
      'Flagged &lt;script&gt;alert(1)&lt;/script&gt; pattern',
    );
    expect(logs).toHaveLength(1);

    // Cross-residency read is blocked.
    expect(() =>
      buildAnalystDecisionLogQuery({
        partition: 'US',
        allowedPartitions: ['EU'],
      }),
    ).toThrow(PortalDecisionLogError);

    expect(
      buildAnalystDecisionLogQuery({
        partition: 'EU',
        allowedPartitions: ['EU', 'UK'],
        outcome: 'escalated',
        limit: 50,
      }),
    ).toBe(
      '/api/v1/compliance/analyst-decisions?partition=EU&limit=50&outcome=escalated',
    );
  });

  it('summarizes jurisdictional compliance queues accurately', () => {
    const records = [
      makeRecord({
        decisionId: 'd1',
        residencyPartition: 'EU',
        outcome: 'escalated',
        status: 'pending_second_signoff',
      }),
      makeRecord({
        decisionId: 'd2',
        residencyPartition: 'EU',
        outcome: 'approved',
        status: 'finalized',
      }),
      makeRecord({
        decisionId: 'd3',
        residencyPartition: 'US',
        outcome: 'rejected',
        status: 'finalized',
      }),
    ];

    const summary = summarizeJurisdictionalQueue(records, 'EU', ['EU']);
    expect(summary).toEqual({
      partition: 'EU',
      total: 2,
      pendingDualSignoff: 1,
      finalized: 1,
      byOutcome: { approved: 1, rejected: 0, escalated: 1 },
    });
  });
});
