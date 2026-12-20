import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_VAULT_ENTRY_FLAG,
  CREDENTIAL_VAULT_ENTRY_HTTP_STATUS,
  CredentialVaultEntryError,
  describeCredentialVaultEntry,
  parseCredentialVaultEntryRequest,
  parseIdempotencyKey,
} from './index';

const SECRET = 'test-signing-secret-not-real-0002';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof CredentialVaultEntryError ? err.code : 'OTHER';
  }
  return undefined;
}

describe('credential vault entry contract', () => {
  it('parses a valid entry and keeps the value out of the log view', () => {
    const request = parseCredentialVaultEntryRequest({
      provider: 'stripe',
      name: 'webhook_signing_secret',
      kind: 'webhook_signing_secret',
      value: SECRET,
      ttlDays: 30,
    });
    expect(request).toEqual({
      provider: 'stripe',
      name: 'webhook_signing_secret',
      kind: 'webhook_signing_secret',
      value: SECRET,
      ttlDays: 30,
    });
    expect(JSON.stringify(describeCredentialVaultEntry(request))).not.toContain(SECRET);
    expect(CREDENTIAL_VAULT_ENTRY_FLAG).toBe('credential-vault-entry');
  });

  it('rejects malformed entries with a field and without echoing the value', () => {
    const base = { provider: 'stripe', name: 'secret_key', kind: 'secret_key', value: SECRET };
    const cases: Array<[unknown, string]> = [
      [null, 'INVALID_ENTRY'],
      [{ ...base, secret: SECRET }, 'UNKNOWN_FIELD'],
      [{ ...base, provider: 'Stripe Inc' }, 'INVALID_PROVIDER'],
      [{ ...base, name: '' }, 'INVALID_NAME'],
      [{ ...base, kind: 'password' }, 'INVALID_KIND'],
      [{ ...base, value: 'x'.repeat(7) }, 'INVALID_VALUE'],
      [{ ...base, value: 'x'.repeat(8193) }, 'INVALID_VALUE'],
      [{ ...base, value: `${SECRET}\n` }, 'VALUE_HAS_WHITESPACE'],
      [{ ...base, value: 'has a space inside' }, 'INVALID_VALUE'],
      [{ ...base, ttlDays: 366 }, 'INVALID_TTL'],
      [{ ...base, ttlDays: 1.5 }, 'INVALID_TTL'],
    ];
    for (const [input, code] of cases) {
      expect(codeOf(() => parseCredentialVaultEntryRequest(input))).toBe(code);
      try {
        parseCredentialVaultEntryRequest(input);
      } catch (err) {
        expect((err as Error).message).not.toContain(SECRET);
        expect((err as CredentialVaultEntryError).status).toBe(CREDENTIAL_VAULT_ENTRY_HTTP_STATUS[code as keyof typeof CREDENTIAL_VAULT_ENTRY_HTTP_STATUS]);
      }
    }
  });

  it('validates idempotency keys from headers', () => {
    expect(parseIdempotencyKey('abcdefghijklmnop')).toBe('abcdefghijklmnop');
    expect(parseIdempotencyKey(['abcdefghijklmnop-2', 'other'])).toBe('abcdefghijklmnop-2');
    expect(codeOf(() => parseIdempotencyKey(undefined))).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(codeOf(() => parseIdempotencyKey('short'))).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(codeOf(() => parseIdempotencyKey('has spaces in it!!'))).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });
});
