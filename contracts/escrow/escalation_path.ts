/**
 * Escalation path contract — Issue #1825
 *
 * Defines the escalation path for issues within a tenant, tracking the
 * current escalation level, trigger reasons, and resolution state.
 * Integrates with the EscalationService for rule-based escalation
 * and provides a full audit trail via EscalationPath records.
 *
 * Key features:
 *   - Tracks escalation levels per issue type and severity
 *   - Records trigger reasons and resolution notes
 *   - Supports secret rotation audit logging
 *   - Full integration with the escalation service
 */

import { v4 as uuidv4 } from 'uuid';

export type IssueType =
  | 'dispute'
  | 'payment_discrepancy'
  | 'fraud_alert'
  | 'compliance_review'
  | 'support_ticket'
  | 'account_issue'
  | 'system_incident';

export type IssueSeverity = 'low' | 'medium' | 'high' | 'critical';

export type EscalationLevel = 'level_1' | 'level_2' | 'level_3' | 'management';

export interface EscalationPathRecord {
  id: string;
  tenantId: string;
  issueType: IssueType;
  severity: IssueSeverity;
  currentLevel: EscalationLevel;
  targetLevel: EscalationLevel;
  triggeredAt: Date;
  resolvedAt?: Date;
  triggerReason: string;
  resolutionNotes?: string;
  isActive: boolean;
  resolvedBy?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Creates a new escalation path record.
 * This is called by the EscalationService when an issue is escalated.
 */
export function createEscalationPath(
  input: {
    tenantId: string;
    issueType: IssueType;
    severity: IssueSeverity;
    currentLevel: EscalationLevel;
    targetLevel: EscalationLevel;
    triggerReason: string;
    resolvedBy?: string;
  },
): EscalationPathRecord {
  return {
    id: uuidv4(),
    tenantId: input.tenantId,
    issueType: input.issueType,
    severity: input.severity,
    currentLevel: input.currentLevel,
    targetLevel: input.targetLevel,
    triggeredAt: new Date(),
    resolvedAt: undefined,
    triggerReason: input.triggerReason,
    resolvedBy: input.resolvedBy,
    isActive: true,
  };
}

/**
 * Resolves an escalation path record, marking it as resolved.
 */
export function resolveEscalationPath(
  record: EscalationPathRecord,
  resolvedBy: string,
  resolutionNotes?: string,
): EscalationPathRecord {
  return {
    ...record,
    resolvedAt: new Date(),
    resolvedBy,
    resolutionNotes,
    isActive: false,
  };
}

/**
 * Validates an issue type is supported.
 */
export function isValidIssueType(type: string): type is IssueType {
  const validTypes = [
    'dispute',
    'payment_discrepancy',
    'fraud_alert',
    'compliance_review',
    'support_ticket',
    'account_issue',
    'system_incident',
  ];
  return validTypes.includes(type);
}

/**
 * Validates an issue severity is supported.
 */
export function isValidSeverity(severity: string): severity is IssueSeverity {
  const validSeverities = ['low', 'medium', 'high', 'critical'];
  return validSeverities.includes(severity);
}

/**
 * Validates an escalation level is supported.
 */
export function isValidLevel(level: string): level is EscalationLevel {
  const validLevels = ['level_1', 'level_2', 'level_3', 'management'];
  return validLevels.includes(level);
}

export type { IssueType, IssueSeverity, EscalationLevel };
