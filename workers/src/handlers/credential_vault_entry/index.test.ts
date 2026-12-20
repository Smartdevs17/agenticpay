import { describe, expect, it } from 'vitest';
import {
  CredentialVaultError,
  computeRolloutBucket,
  createCredentialVaultEvents,
  evaluateStagedRollout,
  handleCredentialVaultEntryJson,
  normalizeCredentialVaultEntry,
  type CredentialVaultEntryInput,
  type StagedRolloutConfig,
} from './index';

const NOW = 1_800_000_000_000;

function validEntry(
  overrides: Partial<CredentialVaultEntryInput> = {},
): CredentialVaultEntryInput {
  return {
    entryId: 'cred_stripe_01',
    orgId: 'org_acme',
    provider: 'Stripe',
    keyVersion: 1,
    ciphertext: btoa('test-ciphertext-fixture-payload-0001'),
    iv: btoa('test-iv-00000001'),
    authTag: btoa('test-tag-0000001'),
    expiresAt: NOW + 86_400_000,
    traceId: 'trace-1',
    ...overrides,
  };
}

describe('edge credential vault entry staged rollout (#1759)', () => {
  it('enforces kill switch, denylist, allowlist, and deterministic percentage buckets', () => {
    const config: StagedRolloutConfig = {
      stage: 'percentage',
      rolloutPercent: 50,
      allowlistOrgs: ['org_vip'],
      denylistOrgs: ['org_blocked'],
      salt: 'wave-12',
    };

    expect(
      evaluateStagedRollout(
        { orgId: 'org_blocked', entryId: 'cred_1' },
        config,
      ),
    ).toMatchObject({ allowed: false, reason: 'denied_denylist' });

    expect(
      evaluateStagedRollout({ orgId: 'org_vip', entryId: 'cred_1' }, config),
    ).toMatchObject({ allowed: true, reason: 'allowed_allowlist' });

    expect(
      evaluateStagedRollout(
        { orgId: 'org_vip', entryId: 'cred_1' },
        { ...config, emergencyKillSwitch: true },
      ),
    ).toMatchObject({ allowed: false, reason: 'denied_kill_switch' });

    expect(
      evaluateStagedRollout(
        { orgId: 'org_vip', entryId: 'cred_1' },
        { stage: 'disabled', rolloutPercent: 0, allowlistOrgs: ['org_vip'] },
      ),
    ).toMatchObject({ allowed: false, reason: 'denied_disabled' });

    const bucket = computeRolloutBucket('org_acme', 'cred_1', 'wave-12');
    const first = evaluateStagedRollout(
      { orgId: 'org_acme', entryId: 'cred_1' },
      { stage: 'percentage', rolloutPercent: bucket + 1, salt: 'wave-12' },
    );
    const second = evaluateStagedRollout(
      { orgId: 'org_acme', entryId: 'cred_1' },
      { stage: 'percentage', rolloutPercent: bucket, salt: 'wave-12' },
    );
    expect(first).toMatchObject({
      allowed: true,
      reason: 'allowed_rollout',
      bucket,
    });
    expect(second).toMatchObject({
      allowed: false,
      reason: 'deferred_rollout',
      bucket,
    });
  });

  it('rejects invalid rollout configs such as canary > 25%', () => {
    expect(() =>
      evaluateStagedRollout(
        { orgId: 'org_acme', entryId: 'cred_1' },
        { stage: 'canary', rolloutPercent: 40 },
      ),
    ).toThrow(CredentialVaultError);
  });

  it('normalizes valid sealed entries and rejects plaintext secrets or expired entries', () => {
    const lines: string[] = [];
    const events = createCredentialVaultEvents((line) => lines.push(line));

    const normalized = normalizeCredentialVaultEntry(validEntry(), {
      nowMs: NOW,
      events,
    });
    expect(normalized).toMatchObject({
      entryId: 'cred_stripe_01',
      orgId: 'org_acme',
      provider: 'stripe',
      keyVersion: 1,
    });
    expect(normalized.ciphertextFingerprint).toMatch(/^fnv1a:[0-9a-f]{8}$/);
    // Logs must never contain the raw ciphertext payload.
    expect(lines.join('\n')).not.toContain(validEntry().ciphertext);

    expect(() =>
      normalizeCredentialVaultEntry(
        validEntry({ ciphertext: ['sk', 'live', '1234567890abcdef123456' }),
        { nowMs: NOW, events },
      ),
    ).toThrow(/plaintext secret/i);

    expect(() =>
      normalizeCredentialVaultEntry(
        validEntry({
          ciphertext: `S${'A'.repeat(55)}`,
        }),
        { nowMs: NOW, events },
      ),
    ).toThrow(/plaintext secret/i);

    expect(() =>
      normalizeCredentialVaultEntry(validEntry({ expiresAt: NOW - 1 }), {
        nowMs: NOW,
        events,
      }),
    ).toThrow(/past/);

    expect(
      events.snapshot()['credential_vault.entry_rejected.PLAINTEXT_SECRET_DETECTED'],
    ).toBe(2);
    expect(
      events.snapshot()['credential_vault.entry_validated.validated'],
    ).toBe(1);
  });

  it('handles raw JSON end-to-end and withholds entry when deferred by rollout', () => {
    const result = handleCredentialVaultEntryJson(
      JSON.stringify(validEntry()),
      { stage: 'ga', rolloutPercent: 100 },
      { nowMs: NOW },
    );
    expect(result.rollout).toMatchObject({ allowed: true, reason: 'allowed_ga' });
    expect(result.entry?.provider).toBe('stripe');

    const deferred = handleCredentialVaultEntryJson(
      JSON.stringify(validEntry()),
      { stage: 'canary', rolloutPercent: 0 },
      { nowMs: NOW },
    );
    expect(deferred.rollout).toMatchObject({
      allowed: false,
      reason: 'deferred_rollout',
    });
    expect(deferred.entry).toBeNull();

    expect(() =>
      handleCredentialVaultEntryJson('{bad-json', {
        stage: 'ga',
        rolloutPercent: 100,
      }),
    ).toThrow(/JSON/);
  });
});
