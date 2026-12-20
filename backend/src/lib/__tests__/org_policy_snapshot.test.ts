import { describe, expect, it } from 'vitest';
import {
  OrgPolicySnapshotCoordinator,
  OrgPolicySnapshotError,
  createOrgPolicySnapshotTelemetry,
  deserializeCheckpointToken,
  serializeCheckpointToken,
  type OrgPolicyRule,
} from '../org_policy_snapshot.js';

const SECRET = 's'.repeat(32);
const NOW = 1_800_000_000_000;

function sampleRules(count = 5): OrgPolicyRule[] {
  return Array.from({ length: count }, (_, i) => ({
    ruleId: `rule_${String(i).padStart(2, '0')}`,
    category: 'limits',
    effect: i % 2 === 0 ? 'allow' : 'review',
    version: 1,
    limitMinor: 10_000 * (i + 1),
    currency: 'usd',
    jurisdictions: ['us', 'gb'],
  }));
}

describe('org policy snapshot coordinator (#1756)', () => {
  it('resumes from a signed checkpoint token across coordinators with identical final digest', () => {
    const rules = sampleRules(5);
    const baseline = new OrgPolicySnapshotCoordinator({
      now: () => NOW,
      telemetry: createOrgPolicySnapshotTelemetry(() => {}),
    });
    baseline.startJob({
      jobId: 'job_1',
      orgId: 'org_acme',
      policyVersion: 3,
      rules,
      batchSize: 2,
    });
    while (baseline.getCheckpoint('job_1')?.status !== 'completed') {
      baseline.processNextBatch('job_1');
    }
    const expected = baseline.finalize('job_1');

    // Worker 1 processes one batch and persists a signed checkpoint token.
    const logs: string[] = [];
    const worker1 = new OrgPolicySnapshotCoordinator({
      now: () => NOW,
      telemetry: createOrgPolicySnapshotTelemetry((line) => logs.push(line)),
    });
    worker1.startJob({
      jobId: 'job_1',
      orgId: 'org_acme',
      policyVersion: 3,
      rules: [...rules].reverse(),
      batchSize: 2,
    });
    const cp1 = worker1.processNextBatch('job_1', { expectedCursor: 0 });
    expect(cp1.cursor).toBe(2);
    expect(cp1.status).toBe('in_progress');

    const token = serializeCheckpointToken(cp1, SECRET);

    // Worker 2 verifies the token, resumes from cursor 2, and completes.
    const worker2 = new OrgPolicySnapshotCoordinator({
      now: () => NOW + 10_000,
      telemetry: createOrgPolicySnapshotTelemetry((line) => logs.push(line)),
    });
    const decoded = deserializeCheckpointToken(token, SECRET);
    worker2.resumeFromCheckpoint(decoded, rules, 2);

    const processedStarts: number[] = [];
    while (worker2.getCheckpoint('job_1')?.status !== 'completed') {
      worker2.processNextBatch('job_1', {
        onBatch: (_b, start) => processedStarts.push(start),
      });
    }

    expect(processedStarts).toEqual([2, 4]);
    const actual = worker2.finalize('job_1');
    expect(actual.digest).toBe(expected.digest);
    expect(actual.snapshotId).toBe(expected.snapshotId);
    expect(logs.some((l) => l.includes('org_policy_snapshot.resumed'))).toBe(
      true,
    );
  });

  it('rejects tampered tokens, stale expectedCursor, paused steps, and recovers from batch errors', () => {
    const rules = sampleRules(4);
    const coordinator = new OrgPolicySnapshotCoordinator({
      now: () => NOW,
      telemetry: createOrgPolicySnapshotTelemetry(() => {}),
    });

    coordinator.startJob({
      jobId: 'job_err',
      orgId: 'org_1',
      policyVersion: 1,
      rules,
      batchSize: 2,
    });
    const cp = coordinator.processNextBatch('job_err', { expectedCursor: 0 });
    const token = serializeCheckpointToken(cp, SECRET);

    expect(() =>
      deserializeCheckpointToken(`${token}tampered`, SECRET),
    ).toThrow(OrgPolicySnapshotError);
    expect(() =>
      deserializeCheckpointToken(token, 'x'.repeat(32)),
    ).toThrow(/signature/);

    expect(() =>
      coordinator.processNextBatch('job_err', { expectedCursor: 0 }),
    ).toThrow(/expected cursor 0/);

    coordinator.pauseJob('job_err');
    expect(() => coordinator.processNextBatch('job_err')).toThrow(/paused/);

    // Resume and inject a transient failure on batch 2.
    coordinator.resumeFromCheckpoint(
      coordinator.getCheckpoint('job_err')!,
      rules,
      2,
    );
    expect(() =>
      coordinator.processNextBatch('job_err', {
        onBatch: () => {
          throw new Error('storage timeout');
        },
      }),
    ).toThrow('storage timeout');

    const failed = coordinator.getCheckpoint('job_err')!;
    expect(failed.status).toBe('failed');
    expect(failed.cursor).toBe(2);
    expect(failed.lastError).toBe('storage timeout');

    coordinator.resumeFromCheckpoint(failed, rules, 2);
    const done = coordinator.processNextBatch('job_err', { expectedCursor: 2 });
    expect(done.status).toBe('completed');
    expect(coordinator.finalize('job_err').ruleCount).toBe(4);
  });
});
