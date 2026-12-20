/**
 * Shared types, validation, refresh-window evaluation, and webhook envelope
 * builders for session refresh with webhook fan-out (#1754).
 *
 * Dependency-free so it runs identically across edge workers, backend
 * services, and SDKs. Rejects unsafe non-HTTPS / loopback subscriber URLs
 * unless explicitly opted in for local testing.
 */

export type SessionRefreshEventType =
  | 'session.refreshed'
  | 'session.expired'
  | 'session.revoked_replay';

export interface SessionRecord {
  sessionId: string;
  familyId: string;
  orgId: string;
  subjectId: string;
  generation: number;
  issuedAtMs: number;
  expiresAtMs: number;
  revoked: boolean;
}

export interface SessionRefreshPolicy {
  /** New session TTL in milliseconds (default 15 minutes). */
  ttlMs: number;
  /** Lead window before expiry where proactive refresh is recommended. */
  refreshLeadMs: number;
  /** Maximum session generations allowed before forced re-authentication. */
  maxGenerations: number;
}

export interface SessionRefreshDecision {
  action: 'refresh' | 'keep' | 'reject_expired' | 'revoke_replay';
  eventType: SessionRefreshEventType | null;
  nextGeneration: number;
  nextExpiresAtMs: number | null;
  reason: string;
}

export interface SessionWebhookSubscriber {
  subscriberId: string;
  orgId: string;
  endpointUrl: string;
  signingSecret: string;
  events: readonly SessionRefreshEventType[];
  active: boolean;
  /** Only allow non-HTTPS / loopback URLs when explicitly enabled for dev/test. */
  allowInsecureLocal?: boolean;
}

export interface SessionRefreshWebhookEnvelope {
  eventId: string;
  type: SessionRefreshEventType;
  occurredAtMs: number;
  orgId: string;
  sessionId: string;
  familyId: string;
  subjectId: string;
  generation: number;
  expiresAtMs: number | null;
  reason: string;
  traceId?: string;
}

export type SessionRefreshErrorCode =
  | 'INVALID_SESSION'
  | 'INVALID_POLICY'
  | 'INVALID_SUBSCRIBER'
  | 'UNSAFE_ENDPOINT_URL';

export class SessionRefreshError extends Error {
  readonly code: SessionRefreshErrorCode;

  constructor(code: SessionRefreshErrorCode, message: string) {
    super(message);
    this.name = 'SessionRefreshError';
    this.code = code;
  }
}

export const DEFAULT_SESSION_REFRESH_POLICY: SessionRefreshPolicy = {
  ttlMs: 15 * 60_000,
  refreshLeadMs: 3 * 60_000,
  maxGenerations: 64,
};

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PRIVATE_HOST_PATTERNS: readonly RegExp[] = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(?:1[6-9]|2\d|3[0-1])\./,
  /^\[?::1\]?$/,
  /^\[?fc/i,
  /^\[?fd/i,
  /^0\.0\.0\.0$/,
];

export function validateSessionRefreshPolicy(
  policy: SessionRefreshPolicy,
): void {
  if (!Number.isInteger(policy.ttlMs) || policy.ttlMs < 1_000) {
    throw new SessionRefreshError(
      'INVALID_POLICY',
      'ttlMs must be an integer >= 1000',
    );
  }
  if (
    !Number.isInteger(policy.refreshLeadMs) ||
    policy.refreshLeadMs < 0 ||
    policy.refreshLeadMs >= policy.ttlMs
  ) {
    throw new SessionRefreshError(
      'INVALID_POLICY',
      'refreshLeadMs must be in [0, ttlMs)',
    );
  }
  if (!Number.isInteger(policy.maxGenerations) || policy.maxGenerations < 1) {
    throw new SessionRefreshError(
      'INVALID_POLICY',
      'maxGenerations must be a positive integer',
    );
  }
}

export function validateSessionRecord(session: SessionRecord): void {
  if (
    !SAFE_ID.test(session.sessionId) ||
    !SAFE_ID.test(session.familyId) ||
    !SAFE_ID.test(session.orgId) ||
    !SAFE_ID.test(session.subjectId)
  ) {
    throw new SessionRefreshError(
      'INVALID_SESSION',
      'sessionId, familyId, orgId, and subjectId must be valid identifiers',
    );
  }
  if (!Number.isInteger(session.generation) || session.generation < 1) {
    throw new SessionRefreshError(
      'INVALID_SESSION',
      'generation must be a positive integer',
    );
  }
  if (
    !Number.isFinite(session.issuedAtMs) ||
    !Number.isFinite(session.expiresAtMs) ||
    session.expiresAtMs <= session.issuedAtMs
  ) {
    throw new SessionRefreshError(
      'INVALID_SESSION',
      'expiresAtMs must be greater than issuedAtMs',
    );
  }
}

export function validateSubscriber(subscriber: SessionWebhookSubscriber): void {
  if (!SAFE_ID.test(subscriber.subscriberId) || !SAFE_ID.test(subscriber.orgId)) {
    throw new SessionRefreshError(
      'INVALID_SUBSCRIBER',
      'subscriberId and orgId must be valid identifiers',
    );
  }
  if (!subscriber.signingSecret || subscriber.signingSecret.length < 16) {
    throw new SessionRefreshError(
      'INVALID_SUBSCRIBER',
      'signingSecret must be at least 16 characters',
    );
  }
  if (!Array.isArray(subscriber.events) || subscriber.events.length === 0) {
    throw new SessionRefreshError(
      'INVALID_SUBSCRIBER',
      'subscriber must subscribe to at least one event type',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(subscriber.endpointUrl);
  } catch {
    throw new SessionRefreshError(
      'UNSAFE_ENDPOINT_URL',
      'endpointUrl must be a valid URL',
    );
  }
  if (parsed.username || parsed.password) {
    throw new SessionRefreshError(
      'UNSAFE_ENDPOINT_URL',
      'endpointUrl must not embed credentials',
    );
  }
  if (!subscriber.allowInsecureLocal) {
    if (parsed.protocol !== 'https:') {
      throw new SessionRefreshError(
        'UNSAFE_ENDPOINT_URL',
        'endpointUrl must use https:',
      );
    }
    if (PRIVATE_HOST_PATTERNS.some((re) => re.test(parsed.hostname))) {
      throw new SessionRefreshError(
        'UNSAFE_ENDPOINT_URL',
        `endpointUrl host ${parsed.hostname} is private/loopback`,
      );
    }
  }
}

/**
 * Evaluates whether a session should be rotated, kept, expired, or revoked for
 * refresh-token replay (`presentedGeneration < session.generation`).
 */
export function evaluateSessionRefreshWindow(
  session: SessionRecord,
  options: {
    nowMs: number;
    presentedGeneration?: number;
    force?: boolean;
    policy?: SessionRefreshPolicy;
  },
): SessionRefreshDecision {
  validateSessionRecord(session);
  const policy = options.policy ?? DEFAULT_SESSION_REFRESH_POLICY;
  validateSessionRefreshPolicy(policy);

  const presentedGen = options.presentedGeneration ?? session.generation;
  if (session.revoked || presentedGen < session.generation) {
    return {
      action: 'revoke_replay',
      eventType: 'session.revoked_replay',
      nextGeneration: session.generation,
      nextExpiresAtMs: null,
      reason: session.revoked
        ? 'session family already revoked'
        : `stale refresh generation ${presentedGen} < current ${session.generation}`,
    };
  }

  if (options.nowMs >= session.expiresAtMs) {
    return {
      action: 'reject_expired',
      eventType: 'session.expired',
      nextGeneration: session.generation,
      nextExpiresAtMs: null,
      reason: 'session has expired',
    };
  }

  if (session.generation >= policy.maxGenerations) {
    return {
      action: 'reject_expired',
      eventType: 'session.expired',
      nextGeneration: session.generation,
      nextExpiresAtMs: null,
      reason: 'maximum refresh generations reached; re-authentication required',
    };
  }

  const remainingMs = session.expiresAtMs - options.nowMs;
  if (options.force || remainingMs <= policy.refreshLeadMs) {
    return {
      action: 'refresh',
      eventType: 'session.refreshed',
      nextGeneration: session.generation + 1,
      nextExpiresAtMs: options.nowMs + policy.ttlMs,
      reason: options.force
        ? 'explicit refresh requested'
        : 'session within refresh lead window',
    };
  }

  return {
    action: 'keep',
    eventType: null,
    nextGeneration: session.generation,
    nextExpiresAtMs: session.expiresAtMs,
    reason: 'session outside refresh lead window',
  };
}

export function buildSessionRefreshWebhookEnvelope(params: {
  eventId: string;
  session: SessionRecord;
  decision: SessionRefreshDecision;
  occurredAtMs: number;
  traceId?: string;
}): SessionRefreshWebhookEnvelope | null {
  if (!params.decision.eventType) return null;
  return {
    eventId: params.eventId,
    type: params.decision.eventType,
    occurredAtMs: params.occurredAtMs,
    orgId: params.session.orgId,
    sessionId: params.session.sessionId,
    familyId: params.session.familyId,
    subjectId: params.session.subjectId,
    generation: params.decision.nextGeneration,
    expiresAtMs: params.decision.nextExpiresAtMs,
    reason: params.decision.reason,
    ...(params.traceId ? { traceId: params.traceId } : {}),
  };
}
