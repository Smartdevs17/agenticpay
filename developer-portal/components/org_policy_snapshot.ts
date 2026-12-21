/**
 * Organization policy snapshot UI component helpers (#1744).
 *
 * Client-side utilities for displaying and interacting with policy snapshots,
 * including real-time telemetry visualization and metrics dashboards.
 */

import type { OrgPolicySnapshot, TelemetryEvent } from '../app/org_policy_snapshot';

export interface PolicySnapshotView {
  id: string;
  orgName: string;
  policyCount: number;
  capturedDate: string;
  capturedBy: string;
  reason: string;
  status: 'active' | 'archived';
}

export interface TelemetryChartData {
  timestamp: string;
  info: number;
  warn: number;
  error: number;
}

/**
 * Transform snapshot data for UI display.
 */
export function transformSnapshotForView(snapshot: OrgPolicySnapshot, orgName?: string): PolicySnapshotView {
  return {
    id: snapshot.snapshotId,
    orgName: orgName ?? snapshot.orgId,
    policyCount: snapshot.metadata.totalPolicies,
    capturedDate: new Date(snapshot.capturedAt).toLocaleString(),
    capturedBy: snapshot.capturedBy,
    reason: snapshot.reason,
    status: snapshot.policies.some((p) => p.effectiveUntil === null) ? 'active' : 'archived',
  };
}

/**
 * Aggregate telemetry events by time window for charting.
 */
export function aggregateTelemetryForChart(events: TelemetryEvent[], windowMinutes = 5): TelemetryChartData[] {
  const windowMs = windowMinutes * 60 * 1000;
  const buckets = new Map<number, { info: number; warn: number; error: number }>();

  for (const event of events) {
    const timestamp = new Date(event.timestamp).getTime();
    const bucket = Math.floor(timestamp / windowMs) * windowMs;
    
    const counts = buckets.get(bucket) ?? { info: 0, warn: 0, error: 0 };
    counts[event.level]++;
    buckets.set(bucket, counts);
  }

  return Array.from(buckets.entries())
    .sort(([a], [b]) => a - b)
    .map(([bucket, counts]) => ({
      timestamp: new Date(bucket).toISOString(),
      ...counts,
    }));
}

/**
 * Calculate health score based on telemetry.
 */
export function calculateHealthScore(events: TelemetryEvent[]): { score: number; status: 'healthy' | 'degraded' | 'critical' } {
  if (events.length === 0) return { score: 100, status: 'healthy' };

  const errorCount = events.filter((e) => e.level === 'error').length;
  const warnCount = events.filter((e) => e.level === 'warn').length;
  
  const errorPenalty = (errorCount / events.length) * 50;
  const warnPenalty = (warnCount / events.length) * 20;
  
  const score = Math.max(0, 100 - errorPenalty - warnPenalty);
  
  let status: 'healthy' | 'degraded' | 'critical';
  if (score >= 80) status = 'healthy';
  else if (score >= 50) status = 'degraded';
  else status = 'critical';

  return { score: Math.round(score), status };
}

/**
 * Format metrics for dashboard display.
 */
export function formatMetricsForDashboard(metrics: Record<string, number>): Array<{ name: string; value: string; trend?: 'up' | 'down' }> {
  return Object.entries(metrics).map(([key, value]) => ({
    name: key.replace(/\./g, ' ').replace(/\_/g, ' '),
    value: value.toLocaleString(),
  }));
}
