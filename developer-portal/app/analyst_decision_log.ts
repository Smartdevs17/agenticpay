/**
 * Developer portal presenter & residency-scoped query helpers for the
 * jurisdictional analyst decision log (#1755).
 *
 * Enforces residency partition read boundaries, masks analyst PII emails,
 * escapes rationale HTML before rendering, and aggregates regional compliance
 * queue summaries with structured observability. Zero external dependencies.
 */
import type {
  AnalystDecisionRecord,
  DecisionLogStatus,
  DecisionOutcome,
  ResidencyPartition,
} from '../../backend/src/webhooks/analyst_decision_log/index.js';

export interface PortalDecisionQueryInput {
  partition: ResidencyPartition;
  allowedPartitions: readonly ResidencyPartition[];
  outcome?: DecisionOutcome;
  status?: DecisionLogStatus;
  limit?: number;
  cursor?: string;
}

export interface PortalDecisionViewItem {
  decisionId: string;
  caseId: string;
  orgId: string;
  country: string;
  residencyPartition: ResidencyPartition;
  complianceQueue: string;
  outcome: DecisionOutcome;
  severity: AnalystDecisionRecord['severity'];
  status: DecisionLogStatus;
  safeRationale: string;
  primaryAnalystId: string;
  maskedAnalystEmail: string | null;
  secondaryAnalystId: string | null;
  retentionUntilIso: string;
  shortHash: string;
}

export interface JurisdictionalQueueSummary {
  partition: ResidencyPartition;
  total: number;
  pendingDualSignoff: number;
  finalized: number;
  byOutcome: Record<DecisionOutcome, number>;
}

export class PortalDecisionLogError extends Error {
  readonly code: 'CROSS_RESIDENCY_FORBIDDEN' | 'INVALID_QUERY';

  constructor(
    code: 'CROSS_RESIDENCY_FORBIDDEN' | 'INVALID_QUERY',
    message: string,
  ) {
    super(message);
    this.name = 'PortalDecisionLogError';
    this.code = code;
  }
}

export function escapeRationaleHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function maskEmailAddress(email?: string): string | null {
  if (!email) return null;
  const trimmed = email.trim();
  const at = trimmed.indexOf('@');
  if (at <= 0 || at === trimmed.length - 1) return '***';
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  return `${local[0]}***@${domain}`;
}

export function assertPartitionAccess(
  partition: ResidencyPartition,
  allowedPartitions: readonly ResidencyPartition[],
): void {
  if (!allowedPartitions.includes(partition)) {
    throw new PortalDecisionLogError(
      'CROSS_RESIDENCY_FORBIDDEN',
      `access to residency partition ${partition} is not permitted for this session`,
    );
  }
}

export function buildAnalystDecisionLogQuery(
  input: PortalDecisionQueryInput,
): string {
  assertPartitionAccess(input.partition, input.allowedPartitions);
  const limit = input.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new PortalDecisionLogError(
      'INVALID_QUERY',
      'limit must be an integer between 1 and 100',
    );
  }
  const params = new URLSearchParams({
    partition: input.partition,
    limit: String(limit),
  });
  if (input.outcome) params.set('outcome', input.outcome);
  if (input.status) params.set('status', input.status);
  if (input.cursor) params.set('cursor', input.cursor);
  return `/api/v1/compliance/analyst-decisions?${params.toString()}`;
}

export function formatDecisionLogEntry(
  record: AnalystDecisionRecord,
): PortalDecisionViewItem {
  return {
    decisionId: record.decisionId,
    caseId: record.caseId,
    orgId: record.orgId,
    country: record.country,
    residencyPartition: record.residencyPartition,
    complianceQueue: record.complianceQueue,
    outcome: record.outcome,
    severity: record.severity,
    status: record.status,
    safeRationale: escapeRationaleHtml(record.rationale),
    primaryAnalystId: record.primaryAnalystId,
    maskedAnalystEmail: maskEmailAddress(record.primaryAnalystEmail),
    secondaryAnalystId: record.secondaryAnalystId,
    retentionUntilIso: new Date(record.retentionUntilMs).toISOString(),
    shortHash: record.entryHash.slice(0, 12),
  };
}

export function filterDecisionsByResidencyScope(
  records: readonly AnalystDecisionRecord[],
  allowedPartitions: readonly ResidencyPartition[],
  options: {
    partition?: ResidencyPartition;
    outcome?: DecisionOutcome;
    status?: DecisionLogStatus;
    log?: (line: string) => void;
  } = {},
): PortalDecisionViewItem[] {
  if (options.partition) {
    assertPartitionAccess(options.partition, allowedPartitions);
  }
  const allowed = new Set(allowedPartitions);
  const filtered = records.filter((r) => {
    if (!allowed.has(r.residencyPartition)) return false;
    if (options.partition && r.residencyPartition !== options.partition) {
      return false;
    }
    if (options.outcome && r.outcome !== options.outcome) return false;
    if (options.status && r.status !== options.status) return false;
    return true;
  });

  if (options.log) {
    try {
      options.log(
        JSON.stringify({
          service: 'developer-portal-decision-log',
          event: 'decision_log.queried',
          partition: options.partition ?? 'scoped',
          returnedCount: filtered.length,
        }),
      );
    } catch {
      // Observability must never interrupt portal rendering.
    }
  }

  return filtered.map(formatDecisionLogEntry);
}

export function summarizeJurisdictionalQueue(
  records: readonly AnalystDecisionRecord[],
  partition: ResidencyPartition,
  allowedPartitions: readonly ResidencyPartition[],
): JurisdictionalQueueSummary {
  assertPartitionAccess(partition, allowedPartitions);
  const byOutcome: Record<DecisionOutcome, number> = {
    approved: 0,
    rejected: 0,
    escalated: 0,
  };
  let pendingDualSignoff = 0;
  let finalized = 0;

  for (const r of records) {
    if (r.residencyPartition !== partition) continue;
    byOutcome[r.outcome] += 1;
    if (r.status === 'pending_second_signoff') pendingDualSignoff += 1;
    else finalized += 1;
  }

  return {
    partition,
    total: pendingDualSignoff + finalized,
    pendingDualSignoff,
    finalized,
    byOutcome,
  };
}
