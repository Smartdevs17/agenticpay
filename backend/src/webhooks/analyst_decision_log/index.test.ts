import { describe, expect, it } from 'vitest';
import {
  AnalystDecisionLogReceiver,
  signDecisionWebhookPayload,
} from './index.js';

const SECRET = 'd'.repeat(32);
const NOW = 1_800_000_000_000;
const NOW_SEC = Math.floor(NOW / 1000);

let seq = 1;
function makeDelivery(
  type: string,
  data: Record<string, unknown>,
  opts: { id?: string; secret?: string; ts?: number } = {},
) {
  const payload = JSON.stringify({
    id: opts.id ?? `evt_dec_${seq++}`,
    type,
    data,
  });
  const sig = signDecisionWebhookPayload(
    opts.secret ?? SECRET,
    payload,
    opts.ts ?? NOW_SEC,
  );
  return { payload, sig };
}

describe('analyst decision log jurisdictional webhook (#1755)', () => {
  it('routes EU high-severity decisions to eu-aml-desk, enforces dual signoff, and maintains a verifiable hash chain', () => {
    const logs: string[] = [];
    const receiver = new AnalystDecisionLogReceiver({
      secrets: [SECRET],
      now: () => NOW,
      log: (line) => logs.push(line),
    });

    const recorded = makeDelivery(
      'analyst.decision.recorded',
      {
        decisionId: 'dec_eu_1',
        caseId: 'case_99',
        orgId: 'org_berlin',
        country: 'DE',
        outcome: 'escalated',
        severity: 'high',
        rationale: 'Velocity spike matched PEP watchlist review',
        analystId: 'analyst_1',
        analystEmail: 'alice@agenticpay.io',
      },
      { id: 'evt_eu_1' },
    );

    const r1 = receiver.handle(recorded.payload, recorded.sig);
    expect(r1.status).toBe(200);
    expect(r1.body.data).toMatchObject({
      decisionId: 'dec_eu_1',
      residencyPartition: 'EU',
      complianceQueue: 'eu-aml-desk',
      status: 'pending_second_signoff',
    });

    // Idempotent replay.
    expect(receiver.handle(recorded.payload, recorded.sig).duplicate).toBe(
      true,
    );

    // Primary analyst cannot countersign their own decision.
    const selfSign = makeDelivery('analyst.decision.countersigned', {
      decisionId: 'dec_eu_1',
      reviewerId: 'analyst_1',
    });
    expect(receiver.handle(selfSign.payload, selfSign.sig)).toMatchObject({
      status: 403,
      body: { error: { code: 'SELF_COUNTERSIGN_FORBIDDEN' } },
    });

    // Independent second reviewer finalizes the decision.
    const countersign = makeDelivery('analyst.decision.countersigned', {
      decisionId: 'dec_eu_1',
      reviewerId: 'analyst_2',
    });
    const r2 = receiver.handle(countersign.payload, countersign.sig);
    expect(r2.status).toBe(200);
    expect(r2.body.data).toMatchObject({
      decisionId: 'dec_eu_1',
      status: 'finalized',
      secondaryAnalystId: 'analyst_2',
    });

    // Already finalized cannot be countersigned again.
    const again = makeDelivery('analyst.decision.countersigned', {
      decisionId: 'dec_eu_1',
      reviewerId: 'analyst_3',
    });
    expect(receiver.handle(again.payload, again.sig).status).toBe(409);

    expect(receiver.listPartition('EU')).toHaveLength(2);
    expect(receiver.verifyPartitionChain('EU')).toBe(true);
    expect(logs.some((l) => l.includes('analyst_decision_log.recorded'))).toBe(
      true,
    );
  });

  it('rejects bad signatures, stale timestamps, and unsupported strict jurisdictions', () => {
    const receiver = new AnalystDecisionLogReceiver({
      secrets: [SECRET],
      strictJurisdiction: true,
      now: () => NOW,
      log: () => {},
    });

    const badSig = makeDelivery(
      'analyst.decision.recorded',
      {
        decisionId: 'dec_1',
        caseId: 'case_1',
        orgId: 'org_1',
        country: 'US',
        outcome: 'approved',
        severity: 'low',
        rationale: 'Verified clean invoice',
        analystId: 'a1',
      },
      { secret: 'z'.repeat(32) },
    );
    expect(receiver.handle(badSig.payload, badSig.sig).status).toBe(401);

    const stale = makeDelivery(
      'analyst.decision.recorded',
      {
        decisionId: 'dec_2',
        caseId: 'case_1',
        orgId: 'org_1',
        country: 'US',
        outcome: 'approved',
        severity: 'low',
        rationale: 'Verified clean invoice',
        analystId: 'a1',
      },
      { ts: NOW_SEC - 1000 },
    );
    expect(receiver.handle(stale.payload, stale.sig).status).toBe(401);

    const unsupported = makeDelivery('analyst.decision.recorded', {
      decisionId: 'dec_3',
      caseId: 'case_1',
      orgId: 'org_1',
      country: 'ZZ',
      outcome: 'approved',
      severity: 'low',
      rationale: 'Verified clean invoice',
      analystId: 'a1',
    });
    expect(receiver.handle(unsupported.payload, unsupported.sig)).toMatchObject(
      {
        status: 422,
        body: { error: { code: 'JURISDICTION_UNSUPPORTED' } },
      },
    );
  });
});
