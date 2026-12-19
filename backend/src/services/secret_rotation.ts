/**
 * Secret rotation with explicit transition guards (#1791).
 *
 *   active -stage-> pending -promote-> overlap -complete-> active
 *
 * plus `abort`, `rollback` and `revoke`. Every move and its guards are listed
 * in `SECRET_ROTATION_TRANSITIONS`; nothing else changes the state.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createSecretRotationEvents,
  type SecretRotationEventName,
  type SecretRotationEvents,
} from '../events/secret_rotation/index.js';

export const MAX_OVERLAP_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_OVERLAP_SECONDS = 24 * 60 * 60;
export const MIN_PEPPER_LENGTH = 16;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type SecretState = 'active' | 'pending' | 'overlap' | 'revoked';
export type SecretRotationAction = 'stage' | 'promote' | 'complete' | 'abort' | 'rollback' | 'revoke';

export type SecretRotationErrorCode =
  | 'INVALID_INPUT'
  | 'SECRET_NOT_FOUND'
  | 'SECRET_EXISTS'
  | 'ILLEGAL_TRANSITION'
  | 'ROTATION_REPLAYED'
  | 'OVERLAP_OUT_OF_RANGE'
  | 'OVERLAP_ACTIVE'
  | 'OVERLAP_ENDED'
  | 'REASON_REQUIRED'
  | 'CONCURRENT_UPDATE';

export const SECRET_ROTATION_HTTP_STATUS: Record<SecretRotationErrorCode, number> = {
  INVALID_INPUT: 400,
  SECRET_NOT_FOUND: 404,
  SECRET_EXISTS: 409,
  ILLEGAL_TRANSITION: 409,
  ROTATION_REPLAYED: 409,
  OVERLAP_OUT_OF_RANGE: 400,
  OVERLAP_ACTIVE: 409,
  OVERLAP_ENDED: 409,
  REASON_REQUIRED: 400,
  CONCURRENT_UPDATE: 409,
};

export class SecretRotationError extends Error {
  readonly code: SecretRotationErrorCode;

  constructor(code: SecretRotationErrorCode, message: string) {
    super(message);
    this.name = 'SecretRotationError';
    this.code = code;
  }
}

export interface SecretRecord {
  name: string;
  state: SecretState;
  currentHash: string;
  pendingHash?: string;
  previousHash?: string;
  overlapEndsAt?: number;
  usedRotationIds: string[];
  /** Optimistic concurrency version. */
  version: number;
}

export interface SecretRotationStore {
  load(name: string): Promise<SecretRecord | null>;
  /** False when the name is taken. */
  insert(record: SecretRecord): Promise<boolean>;
  /** False when the stored version is no longer `expectedVersion`. */
  replace(record: SecretRecord, expectedVersion: number): Promise<boolean>;
}

export class InMemorySecretRotationStore implements SecretRotationStore {
  private readonly records = new Map<string, SecretRecord>();

  async load(name: string) {
    const record = this.records.get(name);
    return record ? structuredClone(record) : null;
  }

  async insert(record: SecretRecord) {
    if (this.records.has(record.name)) return false;
    this.records.set(record.name, structuredClone(record));
    return true;
  }

  async replace(record: SecretRecord, expectedVersion: number) {
    if (this.records.get(record.name)?.version !== expectedVersion) return false;
    this.records.set(record.name, structuredClone(record));
    return true;
  }
}

export interface TransitionRequest {
  actorId: string;
  rotationId?: string;
  overlapSeconds?: number;
  force?: boolean;
  reason?: string;
}

type Guard = (record: SecretRecord, request: TransitionRequest, now: number) => SecretRotationErrorCode | null;

const freshRotationId: Guard = (record, { rotationId }) => {
  if (!rotationId || !ID.test(rotationId)) return 'INVALID_INPUT';
  return record.usedRotationIds.includes(rotationId) ? 'ROTATION_REPLAYED' : null;
};

const overlapInRange: Guard = (_record, { overlapSeconds = DEFAULT_OVERLAP_SECONDS }) =>
  Number.isSafeInteger(overlapSeconds) && overlapSeconds >= 0 && overlapSeconds <= MAX_OVERLAP_SECONDS
    ? null
    : 'OVERLAP_OUT_OF_RANGE';

const reasonGiven: Guard = (_record, { reason }) => (reason?.trim() ? null : 'REASON_REQUIRED');

const windowOverOrForced: Guard = (record, request, now) => {
  if (now >= (record.overlapEndsAt ?? 0)) return null;
  if (request.force !== true) return 'OVERLAP_ACTIVE';
  return reasonGiven(record, request, now);
};

const windowOpen: Guard = (record, _request, now) => (now < (record.overlapEndsAt ?? 0) ? null : 'OVERLAP_ENDED');

export const SECRET_ROTATION_TRANSITIONS: Readonly<
  Record<SecretRotationAction, { from: readonly SecretState[]; to: SecretState; guards: readonly Guard[] }>
> = {
  stage: { from: ['active'], to: 'pending', guards: [freshRotationId] },
  promote: { from: ['pending'], to: 'overlap', guards: [overlapInRange] },
  complete: { from: ['overlap'], to: 'active', guards: [windowOverOrForced] },
  abort: { from: ['pending'], to: 'active', guards: [] },
  rollback: { from: ['overlap'], to: 'active', guards: [windowOpen] },
  revoke: { from: ['active', 'pending', 'overlap'], to: 'revoked', guards: [reasonGiven] },
};

const EVENT_FOR: Record<SecretRotationAction, SecretRotationEventName> = {
  stage: 'secret_rotation.staged',
  promote: 'secret_rotation.promoted',
  complete: 'secret_rotation.completed',
  abort: 'secret_rotation.aborted',
  rollback: 'secret_rotation.rolled_back',
  revoke: 'secret_rotation.revoked',
};

export interface SecretRotationOptions {
  /** Server-side key for hashing secrets. Falls back to SECRET_ROTATION_PEPPER. */
  pepper?: string;
  store?: SecretRotationStore;
  events?: SecretRotationEvents;
  now?: () => number;
}

export function createSecretRotationService(options: SecretRotationOptions = {}) {
  const pepper = options.pepper ?? process.env.SECRET_ROTATION_PEPPER ?? '';
  if (pepper.length < MIN_PEPPER_LENGTH) {
    throw new SecretRotationError('INVALID_INPUT', `pepper must be at least ${MIN_PEPPER_LENGTH} characters`);
  }
  const store = options.store ?? new InMemorySecretRotationStore();
  const events = options.events ?? createSecretRotationEvents();
  const now = options.now ?? Date.now;

  const hash = (secret: string) => createHmac('sha256', pepper).update(secret).digest('hex');
  const generate = () => `sec_${randomBytes(32).toString('base64url')}`;

  function deny(code: SecretRotationErrorCode, secretName: string, actorId?: string): never {
    events.emit({ name: 'secret_rotation.denied', secretName, actorId, reason: code });
    throw new SecretRotationError(code, `secret rotation refused: ${code}`);
  }

  async function transition(
    name: string,
    action: SecretRotationAction,
    request: TransitionRequest,
    change: (record: SecretRecord) => Partial<SecretRecord>,
  ): Promise<SecretRecord> {
    const { actorId } = request;
    if (!ID.test(actorId ?? '')) deny('INVALID_INPUT', name, actorId);
    const record = await store.load(name);
    if (!record) deny('SECRET_NOT_FOUND', name, actorId);
    const rule = SECRET_ROTATION_TRANSITIONS[action];
    if (!rule.from.includes(record.state)) deny('ILLEGAL_TRANSITION', name, actorId);
    const at = now();
    for (const guard of rule.guards) {
      const failure = guard(record, request, at);
      if (failure) deny(failure, name, actorId);
    }
    const next: SecretRecord = { ...record, ...change(record), state: rule.to, version: record.version + 1 };
    if (!(await store.replace(next, record.version))) deny('CONCURRENT_UPDATE', name, actorId);
    events.emit({
      name: EVENT_FOR[action],
      secretName: name,
      actorId,
      from: record.state,
      to: next.state,
      reason: request.reason,
    });
    return next;
  }

  const settled = { pendingHash: undefined, previousHash: undefined, overlapEndsAt: undefined };

  return {
    async register(name: string, actorId: string): Promise<{ secret: string }> {
      if (!ID.test(name) || !ID.test(actorId)) deny('INVALID_INPUT', name, actorId);
      const secret = generate();
      const record: SecretRecord = { name, state: 'active', currentHash: hash(secret), usedRotationIds: [], version: 1 };
      if (!(await store.insert(record))) deny('SECRET_EXISTS', name, actorId);
      events.emit({ name: 'secret_rotation.registered', secretName: name, actorId, to: 'active' });
      return { secret };
    },

    async stage(name: string, request: { actorId: string; rotationId: string }): Promise<{ secret: string }> {
      const secret = generate();
      await transition(name, 'stage', request, (record) => ({
        pendingHash: hash(secret),
        usedRotationIds: [...record.usedRotationIds, request.rotationId],
      }));
      return { secret };
    },

    async promote(name: string, request: { actorId: string; overlapSeconds?: number }) {
      const next = await transition(name, 'promote', request, (record) => ({
        currentHash: record.pendingHash as string,
        previousHash: record.currentHash,
        pendingHash: undefined,
        overlapEndsAt: now() + (request.overlapSeconds ?? DEFAULT_OVERLAP_SECONDS) * 1000,
      }));
      return { state: next.state, overlapEndsAt: next.overlapEndsAt as number };
    },

    async complete(name: string, request: { actorId: string; force?: boolean; reason?: string }) {
      return { state: (await transition(name, 'complete', request, () => settled)).state };
    },

    async abort(name: string, request: { actorId: string; reason?: string }) {
      return { state: (await transition(name, 'abort', request, () => settled)).state };
    },

    async rollback(name: string, request: { actorId: string; reason?: string }) {
      const next = await transition(name, 'rollback', request, (record) => ({
        ...settled,
        currentHash: record.previousHash as string,
      }));
      return { state: next.state };
    },

    async revoke(name: string, request: { actorId: string; reason: string }) {
      return { state: (await transition(name, 'revoke', request, () => settled)).state };
    },

    /** Constant-time check of a presented secret against what is currently honoured. */
    async verify(name: string, candidate: string): Promise<'current' | 'previous' | null> {
      const record = await store.load(name);
      if (!record || record.state === 'revoked' || typeof candidate !== 'string') return null;
      const presented = Buffer.from(hash(candidate), 'hex');
      const matches = (stored?: string) => !!stored && timingSafeEqual(presented, Buffer.from(stored, 'hex'));
      if (matches(record.currentHash)) return 'current';
      return matches(record.previousHash) && now() < (record.overlapEndsAt ?? 0) ? 'previous' : null;
    },
  };
}
