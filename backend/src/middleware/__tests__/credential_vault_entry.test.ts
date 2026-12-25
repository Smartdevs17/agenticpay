import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express, { type RequestHandler } from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import {
  createCredentialVaultEntryEvents,
  createCredentialVaultEntryRouter,
  type FlagEvaluator,
} from '../credential_vault_entry.js';
import { ProviderCredentialVault } from '../../services/provider-credentials.js';
import { evictTenantKeyCache, isEncrypted } from '../../encryption/column-encryptor.js';
// The .ts source on purpose: a stale src/config/featureFlags.js twin shadows `.js` imports under vitest.
import { featureFlags } from '../../config/featureFlags.ts';

const SECRET = 'test-provider-credential-not-real-0001';
const KEY = 'entry-key-0000000001';

interface Harness {
  url: string;
  vault: ProviderCredentialVault;
  lines: string[];
  events: ReturnType<typeof createCredentialVaultEntryEvents>;
  flagCalls: Array<[string, string | undefined]>;
}

let server: Server | undefined;

/** Stub authentication: `x-test-user` / `x-test-role` stand in for a verified session. */
const stubAuth: RequestHandler = (req, _res, next) => {
  const id = req.headers['x-test-user'];
  if (typeof id === 'string') {
    req.user = { id, tenantId: 'tenant_1', role: String(req.headers['x-test-role'] ?? 'admin'), method: 'session' };
  }
  next();
};

async function start(options: { enabledFor?: string[]; vault?: ProviderCredentialVault; flags?: FlagEvaluator } = {}): Promise<Harness> {
  const vault = options.vault ?? new ProviderCredentialVault({ now: () => new Date('2026-12-19T00:00:00.000Z') });
  const lines: string[] = [];
  const events = createCredentialVaultEntryEvents((line) => lines.push(line));
  const flagCalls: Array<[string, string | undefined]> = [];
  const enabledFor = new Set(options.enabledFor ?? ['user_admin', 'user_member']);
  const flags: FlagEvaluator = options.flags ?? {
    evaluate(name, identifier) {
      flagCalls.push([name, identifier]);
      return identifier !== undefined && enabledFor.has(identifier);
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/v1/credential-vault', createCredentialVaultEntryRouter({ vault, flags, events, authenticate: stubAuth }).router);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server!.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/api/v1/credential-vault`, vault, lines, events, flagCalls };
}

function post(h: Harness, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${h.url}/entries`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-test-user': 'user_admin',
      'idempotency-key': KEY,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

const entry = { provider: 'stripe', name: 'secret_key', kind: 'secret_key', value: SECRET, ttlDays: 30 };

describe('credential vault entry behind the credential-vault-entry flag', () => {
  beforeEach(() => {
    delete process.env.COLUMN_ENCRYPTION_MASTER_KEY;
    evictTenantKeyCache();
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    evictTenantKeyCache();
  });

  it('stores an entry encrypted and returns a receipt without the value', async () => {
    const h = await start();
    const response = await post(h, entry, { 'x-request-id': 'req-1' });
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('pragma')).toBe('no-cache');
    const text = await response.text();
    expect(text).not.toContain(SECRET);
    const { data } = JSON.parse(text);
    expect(data).toMatchObject({
      provider: 'stripe',
      name: 'secret_key',
      kind: 'secret_key',
      version: 1,
      enteredBy: 'user_admin',
      replayed: false,
      storedAt: '2026-12-19T00:00:00.000Z',
      expiresAt: '2027-01-18T00:00:00.000Z',
    });
    expect(h.vault.reveal({ provider: 'stripe', name: 'secret_key' })).toBe(SECRET);
    const raw = (h.vault as unknown as { credentials: Map<string, { ciphertext: string }> }).credentials;
    expect(isEncrypted([...raw.values()][0].ciphertext)).toBe(true);

    expect(h.flagCalls).toContainEqual(['credential-vault-entry', 'user_admin']);
    expect(h.events.snapshot()).toMatchObject({ 'credential_vault_entry.stored': 1 });
    expect(h.lines.some((line) => line.includes('"requestId":"req-1"'))).toBe(true);
    expect(h.lines.join('\n')).not.toContain(SECRET);
  });

  it('returns 403 FEATURE_DISABLED when the flag is off for the principal, whatever the headers say', async () => {
    const h = await start({ enabledFor: ['someone_else'] });
    const response = await post(h, entry, { 'x-user-id': 'someone_else' });
    expect(response.status).toBe(403);
    expect((await response.json()).error).toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(h.flagCalls).toEqual([['credential-vault-entry', 'user_admin']]);
    expect(h.vault.has('stripe', 'secret_key')).toBe(false);
    expect(h.events.snapshot()).toMatchObject({ 'credential_vault_entry.flag_denied': 1 });
  });

  it.skipIf(process.env.FEATURE_CREDENTIAL_VAULT_ENTRY !== undefined)('is off by default in the real flag registry', async () => {
    expect(featureFlags.get('credential-vault-entry')?.currentStrategy).toBe('none');
    const h = await start({ flags: featureFlags });
    expect((await post(h, entry)).status).toBe(403);
  });

  it('reports availability for the signed-in principal', async () => {
    const h = await start({ enabledFor: ['user_admin'] });
    const on = await fetch(`${h.url}/availability`, { headers: { 'x-test-user': 'user_admin' } });
    expect(await on.json()).toEqual({ data: { enabled: true, flag: 'credential-vault-entry' } });
    const off = await fetch(`${h.url}/availability`, { headers: { 'x-test-user': 'user_other' } });
    expect((await off.json()).data.enabled).toBe(false);
    expect((await fetch(`${h.url}/availability`)).status).toBe(401);
  });

  it('requires authentication and an admin or owner role', async () => {
    const h = await start();
    const anonymous = await fetch(`${h.url}/entries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': KEY },
      body: JSON.stringify(entry),
    });
    expect(anonymous.status).toBe(401);
    expect((await anonymous.json()).error.code).toBe('AUTH_REQUIRED');

    const member = await post(h, entry, { 'x-test-user': 'user_member', 'x-test-role': 'member' });
    expect(member.status).toBe(403);
    expect((await member.json()).error.code).toBe('FORBIDDEN');
    expect(h.vault.has('stripe', 'secret_key')).toBe(false);
  });

  it('replays a retried entry, refuses a reused key with a different body and scopes keys per principal', async () => {
    const h = await start({ enabledFor: ['user_admin', 'user_owner'] });
    const first = await (await post(h, entry)).json();
    const retry = await post(h, entry);
    expect(retry.status).toBe(200);
    expect((await retry.json()).data).toEqual({ ...first.data, replayed: true });
    expect(h.vault.get({ provider: 'stripe', name: 'secret_key' })?.version).toBe(1);

    const reused = await post(h, { ...entry, value: `${SECRET}x` });
    expect(reused.status).toBe(409);
    expect((await reused.json()).error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const owner = await post(h, entry, { 'x-test-user': 'user_owner', 'x-test-role': 'owner' });
    expect(owner.status).toBe(201);
    expect((await owner.json()).data.version).toBe(2);
    expect(h.events.snapshot()).toMatchObject({
      'credential_vault_entry.replayed': 1,
      'credential_vault_entry.rejected.IDEMPOTENCY_KEY_REUSED': 1,
    });
  });

  it('validates the body and the idempotency key without echoing the value', async () => {
    const h = await start();
    const missingKey = await post(h, entry, { 'idempotency-key': '' });
    expect((await missingKey.json()).error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');

    const cases: Array<[unknown, string, string?]> = [
      [{ ...entry, extra: true }, 'UNKNOWN_FIELD', 'extra'],
      [{ ...entry, provider: 'Stripe' }, 'INVALID_PROVIDER', 'provider'],
      [{ ...entry, kind: 'password' }, 'INVALID_KIND', 'kind'],
      [{ ...entry, value: 'short' }, 'INVALID_VALUE', 'value'],
      [{ ...entry, value: ` ${SECRET}` }, 'VALUE_HAS_WHITESPACE', 'value'],
      [{ ...entry, value: `${SECRET}\u200b` }, 'INVALID_VALUE', 'value'],
      [{ ...entry, ttlDays: 0 }, 'INVALID_TTL', 'ttlDays'],
      [[entry], 'INVALID_ENTRY'],
    ];
    for (const [body, code, field] of cases) {
      const response = await post(h, body, { 'idempotency-key': `key-${code}-000000000` });
      const text = await response.text();
      expect(text).not.toContain(SECRET);
      expect(JSON.parse(text).error).toMatchObject({ code, ...(field ? { field } : {}) });
    }
    expect(h.vault.has('stripe', 'secret_key')).toBe(false);
  });

  it('reports 503 when the vault fails and lets the same key be retried', async () => {
    const vault = new ProviderCredentialVault();
    let fail = true;
    const originalPut = vault.put.bind(vault);
    vault.put = (input) => {
      if (fail) throw new Error('PROVIDER_CREDENTIAL_ENCRYPTION_FAILED');
      return originalPut(input);
    };
    const h = await start({ vault });
    const failed = await post(h, entry);
    expect(failed.status).toBe(503);
    expect((await failed.json()).error.code).toBe('VAULT_UNAVAILABLE');

    fail = false;
    const retried = await post(h, entry);
    expect(retried.status).toBe(201);
    expect(h.events.snapshot()).toMatchObject({ 'credential_vault_entry.failed.vault_error': 1, 'credential_vault_entry.stored': 1 });
  });
});
