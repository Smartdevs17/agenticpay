import { describe, expect, it } from 'vitest';
import { OrgPolicySnapshotCollector } from '../app/org_policy_snapshot';
import { buildOrgPolicySnapshotView, type PortalPolicyTelemetryEvent } from './org_policy_snapshot';

describe('developer portal org policy snapshot component (#1744)', () => {
  const collector = new OrgPolicySnapshotCollector({ now: () => 1_700_000_000_000 });

  it('builds filtered policy cards with diff badges and emits structured UI telemetry', () => {
    const prev = collector.capture({
      orgId: 'org-beta',
      revision: 1,
      rules: [{ id: 'r1', action: 'payout.send', effect: 'allow', priority: 10, maxAmountMinor: '5000' }],
    });
    const next = collector.capture({
      orgId: 'org-beta',
      revision: 2,
      rules: [
        { id: 'r1', action: 'payout.send', effect: 'require_review', priority: 10, maxAmountMinor: '5000' },
        { id: 'r2', action: 'vault.rotate', effect: 'deny', priority: 5, currencies: ['USD'], enabled: false },
      ],
    });

    const events: PortalPolicyTelemetryEvent[] = [];
    const diffView = buildOrgPolicySnapshotView(next, {
      previous: prev,
      onTelemetry: (e) => events.push(e),
    });

    expect(diffView.totalRules).toBe(2);
    expect(diffView.enabledRules).toBe(1);
    expect(diffView.cards[0]).toMatchObject({ id: 'r2', changeBadge: 'added' });
    expect(diffView.cards[0].summary).toContain('[disabled]');
    expect(diffView.cards[1]).toMatchObject({ id: 'r1', changeBadge: 'modified' });
    expect(events[0]).toMatchObject({
      event: 'portal.org_policy_snapshot.diff_inspected',
      visibleRuleCount: 2,
    });

    const filtered = buildOrgPolicySnapshotView(next, {
      effectFilter: 'deny',
      onTelemetry: (e) => events.push(e),
    });
    expect(filtered.cards.map((c) => c.id)).toEqual(['r2']);
    expect(events[1]).toMatchObject({
      event: 'portal.org_policy_snapshot.filtered',
      filterEffect: 'deny',
      visibleRuleCount: 1,
    });
  });
});
