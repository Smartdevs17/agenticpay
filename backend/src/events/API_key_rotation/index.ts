/**
 * Typed server actions for API key rotation (#1769).
 *
 * Rotation is exposed as three typed actions, each with a validated input and
 * a discriminated result:
 *
 *   api_key.rotate             create a replacement key, keep the old key in a grace window
 *   api_key.complete_rotation  retire the old key before its grace window ends
 *   api_key.revoke             revoke a key immediately
 *
 * Raw key material is generated with 256 random bits, returned once by
 * `rotate`, and stored only as an HMAC-style SHA-256 hash with a server
 * pepper. A rotation is identified by `rotationId`; replaying the same
 * rotation is refused (`ROTATION_EXISTS`) so a retry cannot mint a second key.
 * New keys may carry only scopes the previous key already had, so rotation
 * cannot escalate privileges.
 *
 * Every action emits a structured `api_key_rotation.*` event and updates
 * counters.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { validateScopes } from '../../lib/api-key-scopes.js';

export const API_KEY_ROTATION_SCOPE_PEPPER_MIN_LENGTH = 16;
export const DEFAULT_GRACE_SECONDS = 7 * 24 * 60 * 60;
export const MAX_GRACE_SECONDS = 30 * 24 * 60 * 60;

export type ApiKeyStatus = 'active' | 'rotating' | 'revoked';

export interface ApiKeyRecord {
  keyId: string;
  tenantId: string;
  /** Public lookup prefix, safe to display. */
  keyPrefix: string;
  /** SHA-256(key + pepper), hex. Never the raw key. */
  keyHash: string;
  scopes: string[];
  status: ApiKeyStatus;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  rotatesEverySeconds?: number;
  rotatedFrom?: string;
  graceUntil?: number;
  revokedAt?: number;
  revokeReason?: string;
  rotationId?: string;
}

export interface ApiKeyRotationStore {
  load(keyId: string): Promise<ApiKeyRecord | null>;
  save(record: ApiKeyRecord): Promise<void>;
}

export class InMemoryApiKeyRotationStore implements ApiKeyRotationStore {
  private readonly records = new Map<string, ApiKeyRecord>();

  async load(keyId: string): Promise<ApiKeyRecord | null> {
    const record = this.records.get(keyId);
    return record ? { ...record, scopes: [...record.scopes] } : null;
  }

  async save(record: ApiKeyRecord): Promise<void> {
    this.records.set(record.keyId, { ...record, scopes: [...record.scopes] });
  }
}

export type ApiKeyRotationErrorCode =
  | 'INVALID_INPUT'
  | 'KEY_NOT_FOUND'
  | 'TENANT_MISMATCH'
  | 'KEY_REVOKED'
  | 'ROTATION_EXISTS'
  | 'SCOPE_ESCALATION'
  | 'ROTATING_KEY_CANNOT_ROTATE';

export class ApiKeyRotationError extends Error {
  readonly code: ApiKeyRotationErrorCode;

  constructor(code: ApiKeyRotationErrorCode, message: string) {
    super(message);
    this.name = 'ApiKeyRotationError';
    this.code = code;
  }
}

export const API_KEY_ROTATION_HTTP_STATUS: Record<ApiKeyRotationErrorCode, number> = {
  INVALID_INPUT: 400,
  KEY_NOT_FOUND: 404,
  TENANT_MISMATCH: 403,
  KEY_REVOKED: 409,
  ROTATION_EXISTS: 409,
  SCOPE_ESCALATION: 403,
  ROTATING_KEY_CANNOT_ROTATE: 409,
};

export type ApiKeyRotationEventName =
  | 'api_key_rotation.rotated'
  | 'api_key_rotation.completed'
  | 'api_key_rotation.revoked'
  | 'api_key_rotation.denied';

export interface ApiKeyRotationEvents {
  emit(event: { name: ApiKeyRotationEventName; keyId?: string; reason?: string; tenantId?: string }): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createApiKeyRotationEvents(
  write: (line: string) => void = (line) => console.info(line),
): ApiKeyRotationEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const key = event.reason ? `${event.name}.${event.reason}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'api-key-rotation', event: name, ...fields }));
      } catch {
        // Observability must never break key operations.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_ID = /^[a-z0-9][a-z0-9_-]{1,63}$/;

export interface ApiKeyRotationActionMap {
  'api_key.rotate': {
    input: { keyId: string; tenantId: string; actorId: string; rotationId: string; graceSeconds?: number; scopes?: string[] };
    result: ApiKeyRotationResult;
  };
  'api_key.complete_rotation': {
    input: { keyId: string; tenantId: string; actorId: string };
    result: ApiKeyRotationResult;
  };
  'api_key.revoke': {
    input: { keyId: string; tenantId: string; actorId: string; reason: string };
    result: ApiKeyRotationResult;
  };
}

export interface ApiKeyRotationResult {
  action: keyof ApiKeyRotationActionMap;
  keyId: string;
  status: ApiKeyStatus;
  newKeyId?: string;
  /** Present only on the first successful rotate response. */
  rawKey?: string;
  keyPrefix?: string;
  maskedKey?: string;
  scopes: string[];
  graceUntil?: number;
  expiresAt?: number;
}

export interface ApiKeyRotationActionOptions {
  store?: ApiKeyRotationStore;
  /** Server-side pepper mixed into key hashes. Falls back to API_KEY_HASH_PEPPER. */
  pepper?: string;
  now?: () => number;
  events?: ApiKeyRotationEvents;
  /** Default lifetime for a replacement key, in seconds. */
  defaultKeyLifetimeSeconds?: number;
  defaultGraceSeconds?: number;
}

export interface ApiKeyRotationActions {
  rotate(input: unknown, context: { tenantId: string; actorId: string }): Promise<ApiKeyRotationResult>;
  completeRotation(input: unknown, context: { tenantId: string; actorId: string }): Promise<ApiKeyRotationResult>;
  revoke(input: unknown, context: { tenantId: string; actorId: string }): Promise<ApiKeyRotationResult>;
  execute<A extends keyof ApiKeyRotationActionMap>(
    action: A,
    input: ApiKeyRotationActionMap[A]['input'] | unknown,
    context: { tenantId: string; actorId: string },
  ): Promise<ApiKeyRotationActionMap[A]['result']>;
}

function fail(code: ApiKeyRotationErrorCode, message: string): never {
  throw new ApiKeyRotationError(code, message);
}

function maskKey(rawKey: string): string {
  return `${rawKey.slice(0, 8)}...${rawKey.slice(-4)}`;
}

function keyHash(rawKey: string, pepper: string): string {
  return createHash('sha256').update(`${pepper}:${rawKey}`).digest('hex');
}

function requireActor(context: { tenantId: string; actorId: string }): { tenantId: string; actorId: string } {
  if (typeof context !== 'object' || context === null || !ID.test(context.tenantId) || !ID.test(context.actorId)) {
    fail('INVALID_INPUT', 'tenantId and actorId are required');
  }
  return context;
}

export function createApiKeyRotationActions(options: ApiKeyRotationActionOptions = {}): ApiKeyRotationActions {
  const store = options.store ?? new InMemoryApiKeyRotationStore();
  const now = options.now ?? Date.now;
  const events = options.events ?? createApiKeyRotationEvents();
  const pepper = options.pepper ?? process.env.API_KEY_HASH_PEPPER ?? '';
  if (typeof pepper !== 'string' || pepper.length < API_KEY_ROTATION_SCOPE_PEPPER_MIN_LENGTH) {
    throw new Error(`API key rotation requires a pepper of at least ${API_KEY_ROTATION_SCOPE_PEPPER_MIN_LENGTH} characters`);
  }
  const defaultLifetime = options.defaultKeyLifetimeSeconds ?? 90 * 24 * 60 * 60;
  const defaultGrace = options.defaultGraceSeconds ?? DEFAULT_GRACE_SECONDS;

  async function loadForTenant(keyId: unknown, tenantId: string): Promise<ApiKeyRecord> {
    if (typeof keyId !== 'string' || !KEY_ID.test(keyId)) fail('INVALID_INPUT', 'keyId is invalid');
    const record = await store.load(keyId);
    if (!record) fail('KEY_NOT_FOUND', `key ${keyId} was not found`);
    if (record.tenantId !== tenantId) fail('TENANT_MISMATCH', `key ${keyId} belongs to another tenant`);
    return record;
  }

  async function rotate(input: unknown, context: { tenantId: string; actorId: string }): Promise<ApiKeyRotationResult> {
    const actor = requireActor(context);
    try {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) fail('INVALID_INPUT', 'rotation input must be an object');
      const data = input as Record<string, unknown>;
      if (typeof data.rotationId !== 'string' || !ID.test(data.rotationId)) fail('INVALID_INPUT', 'rotationId is required');
      const graceSeconds = data.graceSeconds ?? defaultGrace;
      if (typeof graceSeconds !== 'number' || !Number.isSafeInteger(graceSeconds) || graceSeconds < 0 || graceSeconds > MAX_GRACE_SECONDS) {
        fail('INVALID_INPUT', `graceSeconds must be 0-${MAX_GRACE_SECONDS}`);
      }
      const current = await loadForTenant(data.keyId, actor.tenantId);
      if (current.rotationId === data.rotationId) fail('ROTATION_EXISTS', `rotation ${data.rotationId} was already used`);
      if (current.status === 'revoked') fail('KEY_REVOKED', `key ${current.keyId} is revoked`);
      if (current.status === 'rotating') fail('ROTATING_KEY_CANNOT_ROTATE', `key ${current.keyId} is already rotating`);

      const requested = data.scopes === undefined ? current.scopes : validateScopes(data.scopes);
      const escalated = requested.filter((scope) => !current.scopes.includes(scope));
      if (escalated.length > 0) fail('SCOPE_ESCALATION', `rotation cannot add scopes: ${escalated.join(', ')}`);

      const at = now();
      const nowSeconds = Math.floor(at / 1000);
      const rawKey = `apk_live_${randomBytes(32).toString('base64url')}`;
      const newKeyId = `ak_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const graceUntil = nowSeconds + graceSeconds;
      const expiresAt = nowSeconds + defaultLifetime;
      const next: ApiKeyRecord = {
        keyId: newKeyId,
        tenantId: current.tenantId,
        keyPrefix: rawKey.slice(0, 12),
        keyHash: keyHash(rawKey, pepper),
        scopes: requested,
        status: 'active',
        createdAt: nowSeconds,
        updatedAt: nowSeconds,
        expiresAt,
        rotatesEverySeconds: defaultLifetime,
        rotatedFrom: current.keyId,
        rotationId: data.rotationId,
      };
      await store.save(next);
      await store.save({
        ...current,
        status: 'rotating',
        updatedAt: nowSeconds,
        graceUntil,
        rotationId: data.rotationId,
      });
      events.emit({ name: 'api_key_rotation.rotated', keyId: current.keyId, tenantId: current.tenantId });
      return {
        action: 'api_key.rotate',
        keyId: current.keyId,
        newKeyId,
        status: 'rotating',
        rawKey,
        keyPrefix: next.keyPrefix,
        maskedKey: maskKey(rawKey),
        scopes: requested,
        graceUntil,
        expiresAt,
      };
    } catch (err) {
      events.emit({
        name: 'api_key_rotation.denied',
        keyId: typeof (input as { keyId?: unknown })?.keyId === 'string' ? (input as { keyId: string }).keyId : undefined,
        tenantId: actor.tenantId,
        reason: err instanceof ApiKeyRotationError ? err.code.toLowerCase() : 'invalid_input',
      });
      throw err;
    }
  }

  async function completeRotation(input: unknown, context: { tenantId: string; actorId: string }): Promise<ApiKeyRotationResult> {
    const actor = requireActor(context);
    try {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) fail('INVALID_INPUT', 'input must be an object');
      const current = await loadForTenant((input as Record<string, unknown>).keyId, actor.tenantId);
      if (current.status === 'revoked') {
        return { action: 'api_key.complete_rotation', keyId: current.keyId, status: 'revoked', scopes: current.scopes };
      }
      if (current.status !== 'rotating') fail('INVALID_INPUT', `key ${current.keyId} is not rotating`);
      const nowSeconds = Math.floor(now() / 1000);
      await store.save({ ...current, status: 'revoked', updatedAt: nowSeconds, revokedAt: nowSeconds, revokeReason: 'rotation_complete' });
      events.emit({ name: 'api_key_rotation.completed', keyId: current.keyId, tenantId: actor.tenantId });
      return { action: 'api_key.complete_rotation', keyId: current.keyId, status: 'revoked', scopes: current.scopes };
    } catch (err) {
      events.emit({
        name: 'api_key_rotation.denied',
        keyId: typeof (input as { keyId?: unknown })?.keyId === 'string' ? (input as { keyId: string }).keyId : undefined,
        tenantId: actor.tenantId,
        reason: err instanceof ApiKeyRotationError ? err.code.toLowerCase() : 'invalid_input',
      });
      throw err;
    }
  }

  async function revoke(input: unknown, context: { tenantId: string; actorId: string }): Promise<ApiKeyRotationResult> {
    const actor = requireActor(context);
    try {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) fail('INVALID_INPUT', 'input must be an object');
      const data = input as Record<string, unknown>;
      if (typeof data.reason !== 'string' || data.reason.trim().length === 0 || data.reason.length > 500) {
        fail('INVALID_INPUT', 'revoke requires a reason of at most 500 characters');
      }
      const current = await loadForTenant(data.keyId, actor.tenantId);
      if (current.status === 'revoked') {
        return { action: 'api_key.revoke', keyId: current.keyId, status: 'revoked', scopes: current.scopes };
      }
      const nowSeconds = Math.floor(now() / 1000);
      await store.save({
        ...current,
        status: 'revoked',
        updatedAt: nowSeconds,
        revokedAt: nowSeconds,
        revokeReason: data.reason.trim(),
      });
      events.emit({ name: 'api_key_rotation.revoked', keyId: current.keyId, tenantId: actor.tenantId });
      return { action: 'api_key.revoke', keyId: current.keyId, status: 'revoked', scopes: current.scopes };
    } catch (err) {
      events.emit({
        name: 'api_key_rotation.denied',
        keyId: typeof (input as { keyId?: unknown })?.keyId === 'string' ? (input as { keyId: string }).keyId : undefined,
        tenantId: actor.tenantId,
        reason: err instanceof ApiKeyRotationError ? err.code.toLowerCase() : 'invalid_input',
      });
      throw err;
    }
  }

  return {
    rotate,
    completeRotation,
    revoke,
    async execute(action, input, context) {
      switch (action) {
        case 'api_key.rotate':
          return rotate(input, context) as Promise<ApiKeyRotationActionMap[typeof action]['result']>;
        case 'api_key.complete_rotation':
          return completeRotation(input, context) as Promise<ApiKeyRotationActionMap[typeof action]['result']>;
        case 'api_key.revoke':
          return revoke(input, context) as Promise<ApiKeyRotationActionMap[typeof action]['result']>;
        default:
          fail('INVALID_INPUT', `unknown action ${String(action)}`);
      }
    },
  };
}
