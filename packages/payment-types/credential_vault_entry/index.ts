/**
 * Credential vault entry contract (#1749).
 *
 * Shared types and validation for entering a provider credential (Stripe
 * secret key, webhook signing secret, OAuth client secret, ...) into the
 * encrypted provider credential vault. The backend route lives in
 * `backend/src/middleware/credential_vault_entry.ts` and is rolled out behind
 * the `credential-vault-entry` feature flag. Clients use the same parser to
 * validate a form before sending it.
 *
 * The request carries the secret exactly once. Nothing returned by the API
 * (receipt, errors, log fields) contains the secret or anything derived from
 * it. Dependency free so it runs in the backend, workers, web and mobile.
 */

export const CREDENTIAL_VAULT_ENTRY_FLAG = 'credential-vault-entry';
export const CREDENTIAL_VAULT_ENTRY_PATH = '/api/v1/credential-vault';
export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';

export const CREDENTIAL_VAULT_ENTRY_KINDS = [
  'secret_key',
  'publishable_key',
  'webhook_signing_secret',
  'oauth_client_secret',
  'api_token',
] as const;

export type CredentialVaultEntryKind = (typeof CREDENTIAL_VAULT_ENTRY_KINDS)[number];

export const MIN_CREDENTIAL_VALUE_LENGTH = 8;
export const MAX_CREDENTIAL_VALUE_LENGTH = 8_192;
export const MAX_CREDENTIAL_TTL_DAYS = 365;
export const DEFAULT_CREDENTIAL_TTL_DAYS = 90;

export interface CredentialVaultEntryRequest {
  /** Lower-case provider id, e.g. `stripe`. */
  provider: string;
  /** Lower-case credential name within the provider, e.g. `secret_key`. */
  name: string;
  kind: CredentialVaultEntryKind;
  /** The secret. Sent once, never returned. */
  value: string;
  /** Days until the credential is considered stale; defaults to 90. */
  ttlDays?: number;
}

/** What the API returns after an entry is stored. Never contains the value. */
export interface CredentialVaultEntryReceipt {
  id: string;
  provider: string;
  name: string;
  kind: CredentialVaultEntryKind;
  version: number;
  /** ISO timestamps. */
  storedAt: string;
  expiresAt: string;
  enteredBy: string;
  /** True when this response replays an earlier request with the same idempotency key. */
  replayed: boolean;
}

export interface CredentialVaultEntryAvailability {
  enabled: boolean;
  flag: typeof CREDENTIAL_VAULT_ENTRY_FLAG;
}

export type CredentialVaultEntryErrorCode =
  | 'INVALID_ENTRY'
  | 'UNKNOWN_FIELD'
  | 'INVALID_PROVIDER'
  | 'INVALID_NAME'
  | 'INVALID_KIND'
  | 'INVALID_VALUE'
  | 'VALUE_HAS_WHITESPACE'
  | 'INVALID_TTL'
  | 'IDEMPOTENCY_KEY_REQUIRED'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'AUTH_REQUIRED'
  | 'FORBIDDEN'
  | 'FEATURE_DISABLED'
  | 'VAULT_UNAVAILABLE';

export const CREDENTIAL_VAULT_ENTRY_HTTP_STATUS: Record<CredentialVaultEntryErrorCode, number> = {
  INVALID_ENTRY: 400,
  UNKNOWN_FIELD: 400,
  INVALID_PROVIDER: 422,
  INVALID_NAME: 422,
  INVALID_KIND: 422,
  INVALID_VALUE: 422,
  VALUE_HAS_WHITESPACE: 422,
  INVALID_TTL: 422,
  IDEMPOTENCY_KEY_REQUIRED: 400,
  IDEMPOTENCY_KEY_REUSED: 409,
  AUTH_REQUIRED: 401,
  FORBIDDEN: 403,
  FEATURE_DISABLED: 403,
  VAULT_UNAVAILABLE: 503,
};

export class CredentialVaultEntryError extends Error {
  readonly code: CredentialVaultEntryErrorCode;
  readonly field?: string;

  constructor(code: CredentialVaultEntryErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'CredentialVaultEntryError';
    this.code = code;
    if (field !== undefined) this.field = field;
  }

  get status(): number {
    return CREDENTIAL_VAULT_ENTRY_HTTP_STATUS[this.code];
  }
}

const IDENTIFIER = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,128}$/;
const ALLOWED_FIELDS = new Set(['provider', 'name', 'kind', 'value', 'ttlDays']);
// Printable ASCII only: secrets are pasted, and invisible characters are always a paste error.
const PRINTABLE = /^[\x21-\x7e]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isCredentialVaultEntryKind(value: unknown): value is CredentialVaultEntryKind {
  return typeof value === 'string' && (CREDENTIAL_VAULT_ENTRY_KINDS as readonly string[]).includes(value);
}

/**
 * Strictly validate an entry request. Error messages name the field but never
 * echo its value.
 */
export function parseCredentialVaultEntryRequest(input: unknown): CredentialVaultEntryRequest {
  if (!isRecord(input)) throw new CredentialVaultEntryError('INVALID_ENTRY', 'entry must be a JSON object');
  for (const key of Object.keys(input)) {
    if (!ALLOWED_FIELDS.has(key)) throw new CredentialVaultEntryError('UNKNOWN_FIELD', `field ${key.slice(0, 64)} is not allowed`, key.slice(0, 64));
  }
  const { provider, name, kind, value, ttlDays } = input;
  if (typeof provider !== 'string' || !IDENTIFIER.test(provider)) {
    throw new CredentialVaultEntryError('INVALID_PROVIDER', 'provider must be 1-64 lower-case letters, digits, _ or -', 'provider');
  }
  if (typeof name !== 'string' || !IDENTIFIER.test(name)) {
    throw new CredentialVaultEntryError('INVALID_NAME', 'name must be 1-64 lower-case letters, digits, _ or -', 'name');
  }
  if (!isCredentialVaultEntryKind(kind)) {
    throw new CredentialVaultEntryError('INVALID_KIND', `kind must be one of ${CREDENTIAL_VAULT_ENTRY_KINDS.join(', ')}`, 'kind');
  }
  if (typeof value !== 'string' || value.length < MIN_CREDENTIAL_VALUE_LENGTH || value.length > MAX_CREDENTIAL_VALUE_LENGTH) {
    throw new CredentialVaultEntryError(
      'INVALID_VALUE',
      `value must be ${MIN_CREDENTIAL_VALUE_LENGTH}-${MAX_CREDENTIAL_VALUE_LENGTH} characters`,
      'value',
    );
  }
  if (value.trim() !== value) {
    throw new CredentialVaultEntryError('VALUE_HAS_WHITESPACE', 'value has leading or trailing whitespace', 'value');
  }
  if (!PRINTABLE.test(value)) {
    throw new CredentialVaultEntryError('INVALID_VALUE', 'value may only contain printable characters without spaces', 'value');
  }
  if (ttlDays !== undefined && (typeof ttlDays !== 'number' || !Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > MAX_CREDENTIAL_TTL_DAYS)) {
    throw new CredentialVaultEntryError('INVALID_TTL', `ttlDays must be an integer between 1 and ${MAX_CREDENTIAL_TTL_DAYS}`, 'ttlDays');
  }
  return { provider, name, kind, value, ...(ttlDays !== undefined ? { ttlDays } : {}) };
}

export function parseIdempotencyKey(value: unknown): string {
  const key = Array.isArray(value) ? value[0] : value;
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY.test(key)) {
    throw new CredentialVaultEntryError('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header must be 16-128 characters of A-Z, a-z, 0-9, _ or -');
  }
  return key;
}

/** Log-safe view of a request: everything but the value. */
export function describeCredentialVaultEntry(request: CredentialVaultEntryRequest): Omit<CredentialVaultEntryRequest, 'value'> {
  return {
    provider: request.provider,
    name: request.name,
    kind: request.kind,
    ...(request.ttlDays !== undefined ? { ttlDays: request.ttlDays } : {}),
  };
}
