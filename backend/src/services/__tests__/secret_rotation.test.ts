import { describe, expect, it, vi } from 'vitest';
import type {
  SecretRotationEvent,
  SecretRotationLogEntry,
  SecretRotationMetric,
  SecretRotationTraceSpan,
} from '../../events/secret_rotation/index.js';
import {
  SecretNotFoundError,
  SecretRotationService,
  SecretRotationTransitionError,
  getSecretRotationService,
  resetSecretRotationService,
} from '../secret_rotation.js';

describe('SecretRotationService', () => {
  it('completes the full guarded rotation lifecycle and fires observability hooks', async () => {
    let currentTime = new Date('2026-12-19T10:00:00.000Z');
    const logs: SecretRotationLogEntry[] = [];
    const metrics: SecretRotationMetric[] = [];
    const traces: SecretRotationTraceSpan[] = [];
    const events: SecretRotationEvent[] = [];

    const service = new SecretRotationService({
      now: () => currentTime,
      observability: {
        onLog: (entry) => logs.push(entry),
        onMetric: (metric) => metrics.push(metric),
        onTrace: (span) => traces.push(span),
      },
    });
    service.getEventBus().subscribeAll((evt) => {
      events.push(evt);
    });

    const { record: registered, initialPlaintext } = service.registerSecret({
      secretId: 'provider:stripe:webhook',
      provider: 'Stripe',
      initialKeyId: 'key_stripe_v1',
      correlationId: 'corr-001',
    });
    expect(registered.state).toBe('idle');
    expect(registered.provider).toBe('stripe');
    expect(registered.version).toBe(1);

    const scheduled = await service.scheduleRotation({
      secretId: 'provider:stripe:webhook',
      actor: 'scheduler',
      expectedVersion: 1,
    });
    expect(scheduled.state).toBe('scheduled');
    expect(scheduled.version).toBe(2);

    const { record: staged, stagedPlaintext } = await service.stageNewSecret({
      secretId: 'provider:stripe:webhook',
      actor: 'scheduler',
      stagedKeyId: 'key_stripe_v2',
      expectedVersion: 2,
    });
    expect(staged.state).toBe('staging');
    expect(staged.stagedKey?.keyId).toBe('key_stripe_v2');

    const dualActive = await service.activateDualActive({
      secretId: 'provider:stripe:webhook',
      actor: 'scheduler',
      overlapMs: 60 * 60 * 1_000,
      expectedVersion: 3,
    });
    expect(dualActive.state).toBe('dual_active');
    expect(dualActive.overlapExpiresAt).toBe('2026-12-19T11:00:00.000Z');

    currentTime = new Date('2026-12-19T10:15:00.000Z');
    const verifying = await service.verifyStagedSecret({
      secretId: 'provider:stripe:webhook',
      actor: 'verifier',
      expectedVersion: 4,
    });
    expect(verifying.state).toBe('verifying');
    expect(verifying.verifiedAt).toBe('2026-12-19T10:15:00.000Z');

    const completed = await service.commitRotation({
      secretId: 'provider:stripe:webhook',
      actor: 'operator',
      expectedVersion: 5,
    });
    expect(completed.state).toBe('completed');
    expect(completed.activeKey.keyId).toBe('key_stripe_v2');
    expect(completed.previousKey?.keyId).toBe('key_stripe_v1');
    expect(completed.stagedKey).toBeUndefined();
    expect(completed.history).toHaveLength(6);

    // Ensure observability hooks fired and plaintext secrets never leaked anywhere.
    expect(logs.length).toBeGreaterThanOrEqual(6);
    expect(metrics.some((m) => m.name === 'secret_rotation.transition.count')).toBe(true);
    expect(traces.length).toBeGreaterThanOrEqual(6);
    expect(events.some((e) => e.type === 'secret_rotation.completed')).toBe(true);

    const serializedAll = JSON.stringify({ completed, logs, metrics, traces, events });
    expect(serializedAll).not.toContain(initialPlaintext);
    expect(serializedAll).not.toContain(stagedPlaintext);
  });

  it('rejects invalid transitions and emits rejection telemetry', async () => {
    const rejectedEvents: SecretRotationEvent[] = [];
    const onMetric = vi.fn();

    const service = new SecretRotationService({
      observability: { onMetric },
    });
    service.subscribe('secret_rotation.transition_rejected', (evt) => {
      rejectedEvents.push(evt);
    });

    service.registerSecret({
      secretId: 'provider:stellar:signing',
      provider: 'stellar',
    });

    // Cannot commit directly from idle.
    await expect(
      service.commitRotation({
        secretId: 'provider:stellar:signing',
        actor: 'operator',
      }),
    ).rejects.toBeInstanceOf(SecretRotationTransitionError);

    expect(rejectedEvents).toHaveLength(1);
    expect(rejectedEvents[0]?.payload.violations?.[0]?.code).toBe(
      'INVALID_STATE_TRANSITION',
    );
    expect(onMetric).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'secret_rotation.transition.rejected' }),
    );
  });

  it('rolls back cleanly and settles expired overlap windows', async () => {
    let currentTime = new Date('2026-12-19T10:00:00.000Z');
    const expiredEvents: SecretRotationEvent[] = [];
    const rolledBackEvents: SecretRotationEvent[] = [];

    const service = new SecretRotationService({
      now: () => currentTime,
    });
    service.subscribe('secret_rotation.overlap_expired', (evt) => {
      expiredEvents.push(evt);
    });
    service.subscribe('secret_rotation.rolled_back', (evt) => {
      rolledBackEvents.push(evt);
    });

    service.registerSecret({
      secretId: 'provider:paypal:webhook',
      provider: 'paypal',
      initialKeyId: 'key_pp_v1',
    });

    await service.stageNewSecret({
      secretId: 'provider:paypal:webhook',
      actor: 'ops',
      stagedKeyId: 'key_pp_v2',
    });
    await service.activateDualActive({
      secretId: 'provider:paypal:webhook',
      actor: 'ops',
      overlapMs: 30 * 60 * 1_000,
    });

    // Still within overlap window -> should not expire.
    currentTime = new Date('2026-12-19T10:10:00.000Z');
    const notYet = await service.settleExpiredOverlap('provider:paypal:webhook');
    expect(notYet.expired).toBe(false);

    // Advance past overlap expiry -> deterministic rollback.
    currentTime = new Date('2026-12-19T10:45:00.000Z');
    const settled = await service.settleExpiredOverlap('provider:paypal:webhook');
    expect(settled.expired).toBe(true);
    expect(settled.record.state).toBe('rolled_back');
    expect(settled.record.activeKey.keyId).toBe('key_pp_v1');
    expect(settled.record.stagedKey).toBeUndefined();
    expect(expiredEvents).toHaveLength(1);
    expect(rolledBackEvents).toHaveLength(1);

    // Reset back to idle after rollback.
    const reset = await service.resetToIdle({
      secretId: 'provider:paypal:webhook',
      actor: 'ops',
      reason: 'Ready for next scheduled window',
    });
    expect(reset.state).toBe('idle');
  });

  it('handles failure -> reset recovery, unknown secrets, and singleton lifecycle', async () => {
    const service = new SecretRotationService();
    await expect(
      service.scheduleRotation({ secretId: 'missing', actor: 'ops' }),
    ).rejects.toBeInstanceOf(SecretNotFoundError);

    service.registerSecret({
      secretId: 'provider:adyen:webhook',
      provider: 'adyen',
    });
    await service.scheduleRotation({
      secretId: 'provider:adyen:webhook',
      actor: 'ops',
    });
    const failed = await service.failRotation({
      secretId: 'provider:adyen:webhook',
      actor: 'ops',
      reason: 'Upstream KMS timeout',
    });
    expect(failed.state).toBe('failed');
    expect(failed.lastError).toBe('Upstream KMS timeout');

    const recovered = await service.resetToIdle({
      secretId: 'provider:adyen:webhook',
      actor: 'ops',
      reason: 'KMS recovered',
    });
    expect(recovered.state).toBe('idle');
    expect(service.getTransitionHistory('provider:adyen:webhook')).toHaveLength(3);

    resetSecretRotationService();
    const s1 = getSecretRotationService();
    const s2 = getSecretRotationService();
    expect(s1).toBe(s2);
    resetSecretRotationService();
  });
});
