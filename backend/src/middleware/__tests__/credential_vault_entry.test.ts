import { describe, expect, it } from 'vitest';
import {
  CredentialVaultEntryStore,
  createCredentialVaultEntryMiddleware,
  type VaultMiddlewareRequest,
  type VaultMiddlewareResponse,
} from '../credential_vault_entry.js';

const NOW = 1_800_000_000_000;

function makeRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown = null;
  const res: VaultMiddlewareResponse = {
    setHeader(name, value) {
      headers[name] = value;
    },
    status(code) {
      statusCode = code;
      return res;
    },
    json(payload) {
      body = payload;
    },
  };
  return {
    res,
    headers,
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
  };
}

const VALID_BODY = {
  provider: 'stripe',
  keyVersion: 1,
  ciphertext: Buffer.from('test-ciphertext-fixture-payload-0001').toString('base64'),
  iv: Buffer.from('test-iv-00000001').toString('base64'),
  authTag: Buffer.from('test-tag-0000001').toString('base64'),
  expiresAt: NOW + 3_600_000,
};

describe('credential vault entry middleware & store (#1759)', () => {
  it('enforces guarded staged rollout transitions and instant kill-switch rollback', () => {
    const logs: string[] = [];
    const store = new CredentialVaultEntryStore({
      initialRollout: { stage: 'disabled', rolloutPercent: 0 },
      now: () => NOW,
      log: (line) => logs.push(line),
    });

    // Cannot skip directly from disabled -> ga.
    expect(() =>
      store.transitionRollout({ stage: 'ga', rolloutPercent: 100 }, 'ops_1'),
    ).toThrow(/illegal rollout transition/);

    // Step-by-step progression succeeds.
    store.transitionRollout(
      { stage: 'canary', rolloutPercent: 10, allowlistOrgs: ['org_canary'] },
      'ops_1',
    );
    store.transitionRollout({ stage: 'percentage', rolloutPercent: 50 }, 'ops_1');
    store.transitionRollout({ stage: 'ga', rolloutPercent: 100 }, 'ops_1');

    // Emergency rollback to disabled is always allowed.
    const rolledBack = store.transitionRollout(
      { stage: 'disabled', rolloutPercent: 0, emergencyKillSwitch: true },
      'oncall_1',
    );
    expect(rolledBack.stage).toBe('disabled');
    expect(logs.some((l) => l.includes('credential_vault.stage_changed'))).toBe(
      true,
    );
  });

  it('stores versioned entries idempotently, rotates monotonically, and gates secret reveal by scope & expiry', () => {
    let clock = NOW;
    const store = new CredentialVaultEntryStore({
      initialRollout: { stage: 'ga', rolloutPercent: 100 },
      now: () => clock,
      log: () => {},
    });

    const first = store.put(
      { entryId: 'cred_1', orgId: 'org_a', ...VALID_BODY },
      { idempotencyKey: 'idem-1' },
    );
    expect(first.duplicate).toBe(false);
    expect(first.metadata.sha256Fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(
      (first.metadata as unknown as Record<string, unknown>).ciphertext,
    ).toBeUndefined();

    // Idempotent replay returns existing metadata.
    const replay = store.put(
      { entryId: 'cred_1', orgId: 'org_a', ...VALID_BODY },
      { idempotencyKey: 'idem-1' },
    );
    expect(replay.duplicate).toBe(true);
    expect(replay.metadata.keyVersion).toBe(1);

    // Same keyVersion without idempotency replay is rejected.
    expect(() =>
      store.put({ entryId: 'cred_1', orgId: 'org_a', ...VALID_BODY }),
    ).toThrow(/must exceed existing version/);

    // Rotation with keyVersion 2 succeeds.
    const rotated = store.put({
      entryId: 'cred_1',
      orgId: 'org_a',
      ...VALID_BODY,
      keyVersion: 2,
    });
    expect(rotated.metadata.keyVersion).toBe(2);

    // Unauthorized caller cannot reveal ciphertext.
    expect(() =>
      store.revealForAuthorizedService('org_a', 'cred_1', {
        serviceId: 'billing',
        scopes: ['vault:read-meta'],
      }),
    ).toThrow(/vault:reveal/);

    // Authorized caller receives sealed envelope.
    const revealed = store.revealForAuthorizedService('org_a', 'cred_1', {
      serviceId: 'settlement-worker',
      scopes: ['vault:reveal'],
    });
    expect(revealed).toMatchObject({
      keyVersion: 2,
      ciphertext: VALID_BODY.ciphertext,
    });

    // Expired entry is refused on reveal.
    clock = NOW + 4_000_000;
    expect(() =>
      store.revealForAuthorizedService('org_a', 'cred_1', {
        serviceId: 'settlement-worker',
        scopes: ['vault:reveal'],
      }),
    ).toThrow(/expired/);

    // Revoked entry returns null on reveal.
    clock = NOW;
    expect(store.revoke('org_a', 'cred_1', 'admin_1')).toBe(true);
    expect(
      store.revealForAuthorizedService('org_a', 'cred_1', {
        serviceId: 'settlement-worker',
        scopes: ['vault:reveal'],
      }),
    ).toBeNull();
  });

  it('middleware enforces rollout headers, blocks disabled/kill-switch/denylist, and rejects plaintext writes with 422', () => {
    const store = new CredentialVaultEntryStore({
      initialRollout: {
        stage: 'canary',
        rolloutPercent: 0,
        allowlistOrgs: ['org_canary'],
        denylistOrgs: ['org_bad'],
      },
      now: () => NOW,
      log: () => {},
    });
    const mw = createCredentialVaultEntryMiddleware(store, {
      now: () => NOW,
      log: () => {},
    });

    // 1. Missing context -> 400
    const r400 = makeRes();
    let called = false;
    mw({ method: 'POST', headers: {} }, r400.res, () => {
      called = true;
    });
    expect(r400.statusCode).toBe(400);
    expect(called).toBe(false);

    // 2. Denylisted org -> 403
    const r403 = makeRes();
    mw(
      {
        method: 'POST',
        headers: { 'x-org-id': 'org_bad', 'x-vault-entry-id': 'cred_1' },
        body: VALID_BODY,
      },
      r403.res,
      () => {
        called = true;
      },
    );
    expect(r403.statusCode).toBe(403);
    expect(r403.headers['X-Vault-Rollout-Decision']).toBe('denied_denylist');
    expect(called).toBe(false);

    // 3. Allowlisted canary org with plaintext secret -> 422
    const r422 = makeRes();
    mw(
      {
        method: 'POST',
        headers: { 'x-org-id': 'org_canary', 'x-vault-entry-id': 'cred_1' },
        body: { ...VALID_BODY, ciphertext: 'sk_live_secretvalue1234567890' },
      },
      r422.res,
      () => {
        called = true;
      },
    );
    expect(r422.statusCode).toBe(422);
    expect((r422.body as { error: { code: string } }).error.code).toBe(
      'PLAINTEXT_SECRET_DETECTED',
    );
    expect(called).toBe(false);

    // 4. Allowlisted canary org with valid sealed payload -> calls next()
    const r200 = makeRes();
    const okReq: VaultMiddlewareRequest = {
      method: 'POST',
      headers: {
        'x-org-id': 'org_canary',
        'x-vault-entry-id': 'cred_1',
        'x-trace-id': 'tr-9',
      },
      body: VALID_BODY,
    };
    mw(okReq, r200.res, () => {
      called = true;
    });
    expect(called).toBe(true);
    expect(r200.headers['X-Vault-Rollout-Stage']).toBe('canary');
    expect(okReq.validatedVaultEntry?.provider).toBe('stripe');

    // 5. Emergency kill switch -> 503
    store.transitionRollout(
      { stage: 'disabled', rolloutPercent: 0, emergencyKillSwitch: true },
      'oncall',
    );
    const r503 = makeRes();
    called = false;
    mw(okReq, r503.res, () => {
      called = true;
    });
    expect(r503.statusCode).toBe(503);
    expect((r503.body as { error: { code: string } }).error.code).toBe(
      'VAULT_KILL_SWITCH_ACTIVE',
    );
    expect(called).toBe(false);
  });
});
