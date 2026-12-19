import { describe, expect, it, vi } from 'vitest';
import {
  ALLOWED_TRANSITIONS,
  SecretRotationEventBus,
  canTransitionState,
  evaluateTransitionGuards,
  redactSecretMetadata,
  type SecretRotationRecord,
} from './index.js';

function makeRecord(
  overrides: Partial<SecretRotationRecord> = {},
): SecretRotationRecord {
  return {
    secretId: 'provider:stripe:webhook',
    provider: 'stripe',
    state: 'idle',
    version: 1,
    activeKey: {
      keyId: 'key_stripe_active',
      fingerprint: 'fp_active_111',
      createdAt: '2026-12-19T00:00:00.000Z',
    },
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    history: [],
    ...overrides,
  };
}

describe('secret_rotation transition guards', () => {
  it('allows declared state edges and rejects undeclared edges', () => {
    expect(canTransitionState('idle', 'scheduled')).toBe(true);
    expect(canTransitionState('idle', 'completed')).toBe(false);
    expect(canTransitionState('dual_active', 'verifying')).toBe(true);
    expect(canTransitionState('dual_active', 'completed')).toBe(false);
    expect(ALLOWED_TRANSITIONS.verifying).toContain('committing');
  });

  it('rejects optimistic version conflicts', () => {
    const record = makeRecord({ state: 'idle', version: 4 });
    const result = evaluateTransitionGuards(record, {
      toState: 'scheduled',
      trigger: 'schedule',
      actor: 'ops-bot',
      expectedVersion: 3,
    });

    expect(result.allowed).toBe(false);
    expect(result.violations.some((v) => v.code === 'VERSION_CONFLICT')).toBe(true);
  });

  it('rejects missing or whitespace-only actor identifiers', () => {
    const record = makeRecord({ state: 'idle' });
    const result = evaluateTransitionGuards(record, {
      toState: 'scheduled',
      trigger: 'schedule',
      actor: '   ',
    });

    expect(result.allowed).toBe(false);
    expect(result.violations.some((v) => v.code === 'ACTOR_REQUIRED')).toBe(true);
  });

  it('requires a distinct staged key when entering staging or dual_active', () => {
    const record = makeRecord({ state: 'scheduled' });

    const missing = evaluateTransitionGuards(record, {
      toState: 'staging',
      trigger: 'stage',
      actor: 'ops-bot',
    });
    expect(missing.allowed).toBe(false);
    expect(missing.violations.some((v) => v.code === 'STAGED_KEY_MISSING')).toBe(true);

    const duplicate = evaluateTransitionGuards(record, {
      toState: 'staging',
      trigger: 'stage',
      actor: 'ops-bot',
      stagedKey: { ...record.activeKey },
    });
    expect(duplicate.allowed).toBe(false);
    expect(duplicate.violations.some((v) => v.code === 'STAGED_KEY_DUPLICATE')).toBe(true);
  });

  it('enforces bounded overlap windows and rejects expired overlaps', () => {
    const staging = makeRecord({
      state: 'staging',
      stagedKey: {
        keyId: 'key_stripe_next',
        fingerprint: 'fp_next_222',
        createdAt: '2026-12-19T00:05:00.000Z',
      },
    });

    const tooShort = evaluateTransitionGuards(staging, {
      toState: 'dual_active',
      trigger: 'activate_overlap',
      actor: 'ops-bot',
      overlapMs: 500,
    });
    expect(tooShort.allowed).toBe(false);
    expect(tooShort.violations.some((v) => v.code === 'INVALID_OVERLAP_WINDOW')).toBe(true);

    const expiredDualActive = makeRecord({
      state: 'dual_active',
      stagedKey: staging.stagedKey,
      overlapExpiresAt: '2026-12-19T01:00:00.000Z',
    });
    const afterExpiry = evaluateTransitionGuards(expiredDualActive, {
      toState: 'verifying',
      trigger: 'verify',
      actor: 'ops-bot',
      now: new Date('2026-12-19T02:00:00.000Z'),
    });
    expect(afterExpiry.allowed).toBe(false);
    expect(afterExpiry.violations.some((v) => v.code === 'OVERLAP_WINDOW_EXPIRED')).toBe(true);
  });

  it('blocks commit when staged key has not been verified', () => {
    const verifyingUnmarked = makeRecord({
      state: 'verifying',
      stagedKey: {
        keyId: 'key_stripe_next',
        fingerprint: 'fp_next_222',
        createdAt: '2026-12-19T00:05:00.000Z',
      },
      verifiedAt: undefined,
    });

    const result = evaluateTransitionGuards(verifyingUnmarked, {
      toState: 'committing',
      trigger: 'commit',
      actor: 'ops-bot',
    });

    expect(result.allowed).toBe(false);
    expect(result.violations.some((v) => v.code === 'VERIFICATION_REQUIRED')).toBe(true);
  });

  it('requires a reason on rollback and enforces cooldown unless force=true with reason', () => {
    const dualActive = makeRecord({ state: 'dual_active' });
    const missingRollbackReason = evaluateTransitionGuards(dualActive, {
      toState: 'rolling_back',
      trigger: 'rollback',
      actor: 'ops-bot',
      reason: '',
    });
    expect(missingRollbackReason.allowed).toBe(false);
    expect(missingRollbackReason.violations.some((v) => v.code === 'REASON_REQUIRED')).toBe(true);

    const recentlyCompleted = makeRecord({
      state: 'completed',
      lastCompletedAt: '2026-12-19T10:00:00.000Z',
    });

    const blockedByCooldown = evaluateTransitionGuards(recentlyCompleted, {
      toState: 'scheduled',
      trigger: 'schedule',
      actor: 'ops-bot',
      now: new Date('2026-12-19T10:01:00.000Z'),
    });
    expect(blockedByCooldown.allowed).toBe(false);
    expect(blockedByCooldown.violations.some((v) => v.code === 'COOLDOWN_ACTIVE')).toBe(true);

    const forceWithoutReason = evaluateTransitionGuards(recentlyCompleted, {
      toState: 'scheduled',
      trigger: 'schedule',
      actor: 'ops-bot',
      force: true,
      now: new Date('2026-12-19T10:01:00.000Z'),
    });
    expect(forceWithoutReason.allowed).toBe(false);
    expect(forceWithoutReason.violations.some((v) => v.code === 'REASON_REQUIRED')).toBe(true);

    const forceWithReason = evaluateTransitionGuards(recentlyCompleted, {
      toState: 'scheduled',
      trigger: 'schedule',
      actor: 'ops-bot',
      force: true,
      reason: 'Emergency incident rotation',
      now: new Date('2026-12-19T10:01:00.000Z'),
    });
    expect(forceWithReason.allowed).toBe(true);
  });
});

describe('SecretRotationEventBus & redaction', () => {
  it('isolates failing subscribers and records dead-letter entries', async () => {
    const bus = new SecretRotationEventBus();
    const healthy = vi.fn();
    bus.subscribe('secret_rotation.transitioned', function brokenSubscriber() {
      throw new Error('downstream sink unavailable');
    });
    bus.subscribe('secret_rotation.transitioned', healthy);

    await bus.emit('secret_rotation.transitioned', {
      secretId: 'provider:stripe:webhook',
      provider: 'stripe',
      fromState: 'idle',
      toState: 'scheduled',
      trigger: 'schedule',
      actor: 'ops-bot',
      version: 2,
      activeKeyId: 'key_stripe_1',
    });

    expect(healthy).toHaveBeenCalledTimes(1);
    const failed = bus.getFailedDeliveries();
    expect(failed).toHaveLength(1);
    expect(failed[0]?.handlerName).toBe('brokenSubscriber');
    expect(failed[0]?.errorMessage).toContain('downstream sink unavailable');
  });

  it('redacts sensitive metadata fields while preserving secretId', () => {
    const redacted = redactSecretMetadata({
      secretId: 'provider:stripe:webhook',
      plaintext: 'whsec_super_sensitive_value',
      nested: {
        apiToken: 'tok_12345',
        provider: 'stripe',
      },
    });

    expect(redacted.secretId).toBe('provider:stripe:webhook');
    expect(redacted.plaintext).toBe('[REDACTED]');
    expect((redacted.nested as Record<string, unknown>).apiToken).toBe('[REDACTED]');
    expect((redacted.nested as Record<string, unknown>).provider).toBe('stripe');
  });
});
