import { describe, expect, it } from 'vitest';
import {
  ChargebackRecordService,
  computeRolloutBucket,
  type ChargebackServiceEvent,
} from './chargeback_record';

describe('ChargebackRecordService', () => {
  it('enforces staged rollout cohorts, kill-switch, idempotent ingestion, and dispute transitions', () => {
    const events: ChargebackServiceEvent[] = [];
    const service = new ChargebackRecordService({
      now: () => 1_700_000_000_000,
      onEvent: (ev) => events.push(ev),
      rollout: {
        stage: 'canary',
        percentage: 0,
        allowlist: ['tenant-canary-1'],
        denylist: ['tenant-denied-1'],
      },
    });

    const ingest = service.ingestChargeback({
      chargebackId: 'cb-1001',
      tenantId: 'tenant-canary-1',
      paymentId: 'pay-9001',
      amountMinor: 25_000,
      currency: 'USD',
      reasonCode: 'fraudulent',
      evidenceDueAtMs: 1_700_600_000_000,
      idempotencyKey: 'idem-cb-1',
      riskScore: 0.82,
      correlationId: 'corr-cb-1',
    });
    expect(ingest.status).toBe(201);
    expect(ingest.replayed).toBe(false);

    const replay = service.ingestChargeback({
      chargebackId: 'cb-1001',
      tenantId: 'tenant-canary-1',
      paymentId: 'pay-9001',
      amountMinor: 25_000,
      currency: 'USD',
      reasonCode: 'fraudulent',
      evidenceDueAtMs: 1_700_600_000_000,
      idempotencyKey: 'idem-cb-1',
    });
    expect(replay.status).toBe(200);
    expect(replay.replayed).toBe(true);

    // Allowlisted canary tenant is exposed
    const exposed = service.exposeRecord('tenant-canary-1', 'cb-1001', 'corr-cb-1');
    expect(exposed.status).toBe(200);
    expect(exposed.rollout?.reason).toBe('tenant_allowlisted');

    // Non-canary tenant is gated out
    const gated = service.exposeRecord('tenant-unlisted', 'cb-1001');
    expect(gated.status).toBe(403);
    expect(gated.code).toBe('ROLLOUT_NOT_ENABLED');

    // Valid transition open -> evidence_submitted -> won
    const submitted = service.transitionStatus(
      'tenant-canary-1',
      'cb-1001',
      'evidence_submitted',
      'doc-tracking-42',
    );
    expect(submitted.status).toBe(200);
    expect(submitted.data?.evidenceRefs).toEqual(['doc-tracking-42']);

    const won = service.transitionStatus('tenant-canary-1', 'cb-1001', 'won');
    expect(won.status).toBe(200);
    expect(won.data?.status).toBe('won');

    // Terminal state transition rejected with 409
    const invalid = service.transitionStatus('tenant-canary-1', 'cb-1001', 'lost');
    expect(invalid.status).toBe(409);
    expect(invalid.code).toBe('INVALID_STATUS_TRANSITION');

    // Kill-switch immediately gates out even allowlisted tenants
    service.setKillSwitch(true);
    const killed = service.exposeRecord('tenant-canary-1', 'cb-1001');
    expect(killed.status).toBe(403);
    expect(killed.rollout?.reason).toBe('kill_switch_active');

    expect(service.getMetrics()).toEqual({
      ingested: 1,
      replayed: 1,
      exposedReads: 1,
      gatedOutReads: 2,
      transitions: 2,
    });
    expect(events.some((e) => e.event === 'chargeback_record.kill_switch_changed')).toBe(true);
  });

  it('produces deterministic rollout buckets within 0..99', () => {
    const b1 = computeRolloutBucket('tenant-acme-01');
    const b2 = computeRolloutBucket('tenant-acme-01');
    expect(b1).toBe(b2);
    expect(b1).toBeGreaterThanOrEqual(0);
    expect(b1).toBeLessThan(100);
  });
});
