import { describe, expect, it } from 'vitest';
import {
  diffOrgPolicySnapshots,
  OrgPolicySnapshotCollector,
  OrgPolicySnapshotError,
  type OrgPolicyTelemetryRecord,
} from './index';

describe('OrgPolicySnapshotCollector — structured telemetry (#1744)', () => {
  it('captures deterministically sorted immutable snapshots with identical checksums regardless of rule input order', () => {
    const logs: OrgPolicyTelemetryRecord[] = [];
    const spans: Array<{ name: string; attributes: Record<string, string | number | boolean> }> = [];
    const collector = new OrgPolicySnapshotCollector({
      now: () => 1_700_000_000_000,
      onLog: (r) => logs.push(r),
      onSpan: (s) => spans.push({ name: s.name, attributes: s.attributes }),
    });

    const rulesA = [
      { id: 'rule-b', action: 'payout.create', effect: 'require_review' as const, priority: 20, currencies: ['USD', 'EUR'] },
      { id: 'rule-a', action: 'payout.create', effect: 'allow' as const, priority: 10, maxAmountMinor: '10000' },
    ];
    const snap1 = collector.capture({ orgId: 'org-acme', revision: 1, rules: rulesA, traceId: 'tr-1' });
    const snap2 = collector.capture({ orgId: 'org-acme', revision: 1, rules: [...rulesA].reverse() });

    expect(snap1.rules.map((r) => r.id)).toEqual(['rule-a', 'rule-b']);
    expect(snap1.rules[1].currencies).toEqual(['EUR', 'USD']);
    expect(snap1.checksum).toBe(snap2.checksum);
    expect(Object.isFrozen(snap1)).toBe(true);
    expect(logs[0]).toMatchObject({
      event: 'org_policy_snapshot.captured',
      orgId: 'org-acme',
      traceId: 'tr-1',
      ruleCount: 2,
      checksum: snap1.checksum,
    });
    expect(spans[0].attributes).toMatchObject({ ok: true, revision: 1, ruleCount: 2 });
    expect(collector.getCounters().snapshotsCaptured).toBe(2);
  });

  it('computes structural diffs between revisions and records diff telemetry', () => {
    const logs: OrgPolicyTelemetryRecord[] = [];
    const collector = new OrgPolicySnapshotCollector({
      now: () => 1_700_000_000_000,
      onLog: (r) => logs.push(r),
    });

    const v1 = collector.capture({
      orgId: 'org-1',
      revision: 1,
      rules: [
        { id: 'r1', action: 'payment.send', effect: 'allow', priority: 1 },
        { id: 'r2', action: 'payment.refund', effect: 'deny', priority: 2 },
      ],
    });
    const v2 = collector.capture({
      orgId: 'org-1',
      revision: 2,
      rules: [
        { id: 'r1', action: 'payment.send', effect: 'require_review', priority: 1 },
        { id: 'r3', action: 'payout.batch', effect: 'allow', priority: 3 },
      ],
    });

    const diff = collector.diff(v1, v2, { traceId: 'tr-diff' });
    expect(diff.addedRuleIds).toEqual(['r3']);
    expect(diff.removedRuleIds).toEqual(['r2']);
    expect(diff.modifiedRuleIds).toEqual(['r1']);
    expect(diff.unchangedCount).toBe(0);
    expect(collector.getCounters().diffsComputed).toBe(1);
    expect(logs.at(-1)).toMatchObject({
      event: 'org_policy_snapshot.diffed',
      traceId: 'tr-diff',
      diffSummary: { added: 1, removed: 1, modified: 1 },
    });
  });

  it('fails closed on invalid org IDs, duplicate rule IDs, malformed amounts, and cross-org diffs', () => {
    const logs: OrgPolicyTelemetryRecord[] = [];
    const collector = new OrgPolicySnapshotCollector({ onLog: (r) => logs.push(r) });

    expect(() => collector.capture({ orgId: '', revision: 1, rules: [] })).toThrow(OrgPolicySnapshotError);
    expect(() =>
      collector.capture({
        orgId: 'org-1',
        revision: 1,
        rules: [
          { id: 'dup', action: 'pay.send', effect: 'allow', priority: 1 },
          { id: 'dup', action: 'pay.send', effect: 'deny', priority: 2 },
        ],
      }),
    ).toThrow(/duplicate rule id/);
    expect(() =>
      collector.capture({
        orgId: 'org-1',
        revision: 1,
        rules: [{ id: 'r1', action: 'pay.send', effect: 'allow', priority: 1, maxAmountMinor: '-5' }],
      }),
    ).toThrow(/maxAmountMinor/);

    expect(collector.getCounters().validationFailures).toBe(3);
    expect(logs.every((l) => l.event === 'org_policy_snapshot.validation_failed')).toBe(true);

    const a = collector.capture({ orgId: 'org-a', revision: 1, rules: [] });
    const b = collector.capture({ orgId: 'org-b', revision: 1, rules: [] });
    expect(() => diffOrgPolicySnapshots(a, b)).toThrow(/different orgs/);
  });
});
