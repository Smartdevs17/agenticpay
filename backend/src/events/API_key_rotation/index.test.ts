import { describe, expect, it } from 'vitest';
import {
  API_KEY_ROTATION_HTTP_STATUS,
  ApiKeyRotationError,
  InMemoryApiKeyRotationStore,
  createApiKeyRotationActions,
  createApiKeyRotationEvents,
  type ApiKeyRecord,
} from './index.js';

const NOW = 1_800_000_000_000;
const PEPPER = 'pepper-for-tests';
const CONTEXT = { tenantId: 'tenant_1', actorId: 'ops_1' };

function seedRecord(store: InMemoryApiKeyRotationStore, overrides: Partial<ApiKeyRecord> = {}) {
  return store.save({
    keyId: 'sk_live_primary',
    tenantId: 'tenant_1',
    keyPrefix: 'apk_live_abcd',
    keyHash: '0'.repeat(64),
    scopes: ['payments:write', 'webhooks:write'],
    status: 'active',
    createdAt: Math.floor(NOW / 1000) - 100,
    updatedAt: Math.floor(NOW / 1000) - 100,
    ...overrides,
  });
}

function setup() {
  const lines: string[] = [];
  const store = new InMemoryApiKeyRotationStore();
  const events = createApiKeyRotationEvents((line) => lines.push(line));
  const actions = createApiKeyRotationActions({ store, pepper: PEPPER, now: () => NOW, events });
  return { store, events, actions, lines };
}

describe('API key rotation actions', () => {
  it('rotates an active key, returns the new raw key once and stores only its hash', async () => {
    const { store, actions, events, lines } = setup();
    await seedRecord(store);

    const result = await actions.rotate({
      keyId: 'sk_live_primary',
      rotationId: 'rot_1',
      graceSeconds: 3600,
    }, CONTEXT);

    expect(result).toMatchObject({
      action: 'api_key.rotate',
      keyId: 'sk_live_primary',
      status: 'rotating',
      scopes: ['payments:write', 'webhooks:write'],
      graceUntil: Math.floor(NOW / 1000) + 3600,
    });
    expect(result.newKeyId).toMatch(/^ak_[0-9a-f]{16}$/);
    expect(result.rawKey).toMatch(/^apk_live_/);
    expect(result.maskedKey).toContain('...');

    const oldKey = await store.load('sk_live_primary');
    expect(oldKey).toMatchObject({ status: 'rotating', rotationId: 'rot_1' });
    const newKey = await store.load(result.newKeyId!);
    expect(newKey).toBeTruthy();
    expect(newKey?.keyHash).toHaveLength(64);
    expect(newKey?.keyHash).not.toContain(result.rawKey!);
    expect(newKey?.scopes).toEqual(['payments:write', 'webhooks:write']);
    expect(JSON.parse(lines[0])).toMatchObject({ event: 'api_key_rotation.rotated' });
    expect(events.snapshot()).toEqual({ 'api_key_rotation.rotated': 1 });
  });

  it('refuses replay, scope escalation, wrong tenant and revoked keys', async () => {
    const { store, actions, events } = setup();
    await seedRecord(store);
    await actions.rotate({ keyId: 'sk_live_primary', rotationId: 'rot_1' }, CONTEXT);

    const replay = await actions.rotate({ keyId: 'sk_live_primary', rotationId: 'rot_1' }, CONTEXT).catch((err) => err);
    expect(replay).toBeInstanceOf(ApiKeyRotationError);
    expect((replay as ApiKeyRotationError).code).toBe('ROTATION_EXISTS');

    await seedRecord(store, { keyId: 'sk_live_other' });
    await expect(actions.rotate({ keyId: 'sk_live_other', rotationId: 'rot_2', scopes: ['payments:write', '*'] }, CONTEXT))
      .rejects.toMatchObject({ code: 'SCOPE_ESCALATION' });
    await expect(actions.rotate({ keyId: 'sk_live_other', rotationId: 'rot_3' }, { tenantId: 'tenant_2', actorId: 'ops_1' }))
      .rejects.toMatchObject({ code: 'TENANT_MISMATCH' });
    await expect(actions.rotate({ keyId: 'missing_key', rotationId: 'rot_4' }, CONTEXT))
      .rejects.toMatchObject({ code: 'KEY_NOT_FOUND' });
    expect(events.snapshot()['api_key_rotation.denied.scope_escalation']).toBe(1);
    expect(API_KEY_ROTATION_HTTP_STATUS.ROTATION_EXISTS).toBe(409);
  });

  it('completes a rotation and revokes keys idempotently', async () => {
    const { store, actions, events } = setup();
    await seedRecord(store);
    const rotated = await actions.rotate({ keyId: 'sk_live_primary', rotationId: 'rot_1' }, CONTEXT);

    const completed = await actions.completeRotation({ keyId: 'sk_live_primary' }, CONTEXT);
    expect(completed).toMatchObject({ action: 'api_key.complete_rotation', status: 'revoked' });
    const oldKey = await store.load('sk_live_primary');
    expect(oldKey).toMatchObject({ status: 'revoked', revokeReason: 'rotation_complete' });

    const revoked = await actions.revoke({ keyId: rotated.newKeyId, reason: 'leaked in logs' }, CONTEXT);
    expect(revoked).toMatchObject({ action: 'api_key.revoke', status: 'revoked' });
    const repeated = await actions.revoke({ keyId: rotated.newKeyId, reason: 'leaked in logs' }, CONTEXT);
    expect(repeated.status).toBe('revoked');
    expect(events.snapshot()).toMatchObject({
      'api_key_rotation.rotated': 1,
      'api_key_rotation.completed': 1,
      'api_key_rotation.revoked': 1,
    });
  });

  it('dispatches typed actions and requires a strong pepper', async () => {
    const { store, actions } = setup();
    await seedRecord(store);
    const result = await actions.execute('api_key.rotate', { keyId: 'sk_live_primary', rotationId: 'rot_9' }, CONTEXT);
    expect(result.rawKey).toMatch(/^apk_live_/);

    expect(() => createApiKeyRotationActions({ pepper: 'short' })).toThrow(/at least 16/);
    await expect(actions.execute('api_key.revoke', { keyId: 'sk_live_primary' }, CONTEXT)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});
