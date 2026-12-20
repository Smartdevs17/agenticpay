/**
 * Developer portal org policy snapshot presentation & telemetry controller (#1744).
 */

import {
  diffOrgPolicySnapshots,
  type OrgPolicyRule,
  type OrgPolicySnapshot,
  type OrgPolicySnapshotDiff,
  type PolicyEffect,
} from '../app/org_policy_snapshot';

export interface PolicyRuleCardView {
  readonly id: string;
  readonly action: string;
  readonly effect: PolicyEffect;
  readonly priority: number;
  readonly enabled: boolean;
  readonly summary: string;
  readonly changeBadge: 'added' | 'modified' | null;
}

export interface OrgPolicySnapshotView {
  readonly orgId: string;
  readonly revision: number;
  readonly checksum: string;
  readonly totalRules: number;
  readonly enabledRules: number;
  readonly cards: readonly PolicyRuleCardView[];
  readonly diff: OrgPolicySnapshotDiff | null;
}

export interface PortalPolicyTelemetryEvent {
  readonly event:
    | 'portal.org_policy_snapshot.viewed'
    | 'portal.org_policy_snapshot.filtered'
    | 'portal.org_policy_snapshot.diff_inspected';
  readonly orgId: string;
  readonly revision: number;
  readonly checksum: string;
  readonly visibleRuleCount: number;
  readonly filterEffect?: PolicyEffect | 'all';
}

function summarizeRule(rule: OrgPolicyRule): string {
  const parts: string[] = [`${rule.effect} ${rule.action}`];
  if (rule.maxAmountMinor !== null) parts.push(`<= ${rule.maxAmountMinor} minor`);
  if (rule.currencies.length > 0) parts.push(`(${rule.currencies.join(', ')})`);
  if (!rule.enabled) parts.push('[disabled]');
  return parts.join(' ');
}

export function buildOrgPolicySnapshotView(
  snapshot: OrgPolicySnapshot,
  options: {
    previous?: OrgPolicySnapshot | null;
    effectFilter?: PolicyEffect | 'all';
    search?: string;
    onTelemetry?: (event: PortalPolicyTelemetryEvent) => void;
  } = {},
): OrgPolicySnapshotView {
  const diff = options.previous ? diffOrgPolicySnapshots(options.previous, snapshot) : null;
  const addedSet = new Set(diff?.addedRuleIds ?? []);
  const modifiedSet = new Set(diff?.modifiedRuleIds ?? []);
  const query = options.search?.trim().toLowerCase() ?? '';
  const effectFilter = options.effectFilter ?? 'all';

  const filteredRules = snapshot.rules.filter((rule) => {
    if (effectFilter !== 'all' && rule.effect !== effectFilter) return false;
    if (query && !rule.id.toLowerCase().includes(query) && !rule.action.toLowerCase().includes(query)) {
      return false;
    }
    return true;
  });

  const cards: PolicyRuleCardView[] = filteredRules.map((rule) => ({
    id: rule.id,
    action: rule.action,
    effect: rule.effect,
    priority: rule.priority,
    enabled: rule.enabled,
    summary: summarizeRule(rule),
    changeBadge: addedSet.has(rule.id) ? 'added' : modifiedSet.has(rule.id) ? 'modified' : null,
  }));

  options.onTelemetry?.({
    event: diff
      ? 'portal.org_policy_snapshot.diff_inspected'
      : effectFilter !== 'all' || query
        ? 'portal.org_policy_snapshot.filtered'
        : 'portal.org_policy_snapshot.viewed',
    orgId: snapshot.orgId,
    revision: snapshot.revision,
    checksum: snapshot.checksum,
    visibleRuleCount: cards.length,
    filterEffect: effectFilter,
  });

  return Object.freeze({
    orgId: snapshot.orgId,
    revision: snapshot.revision,
    checksum: snapshot.checksum,
    totalRules: snapshot.rules.length,
    enabledRules: snapshot.rules.filter((r) => r.enabled).length,
    cards: Object.freeze(cards),
    diff,
  });
}
