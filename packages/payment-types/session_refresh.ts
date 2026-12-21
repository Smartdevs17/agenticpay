/**
 * Session refresh contract (#1754).
 *
 * Shapes shared by the edge job (`workers/src/jobs/session_refresh`) and its
 * clients: the refresh request, the tokens returned, and the webhook events a
 * refresh can produce. The parsers check what crosses the network, so the job
 * never acts on a half-formed request, backend reply or stored event.
 */

export const SESSION_REFRESH_PATH = '/api/v1/auth/refresh';
export const MAX_SESSION_REFRESH_BYTES = 1024;

/** 32 random bytes in hex, as minted by `backend/src/auth/token-rotation.ts`. */
const REFRESH_TOKEN = /^[0-9a-f]{64}$/;

export interface SessionRefreshRequest {
  refreshToken: string;
}

export interface SessionTokens {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  refreshTokenExpiresAt: string;
}

/** The sign-in a refresh token descends from. */
export interface TokenFamily {
  familyId: string;
  userId: string;
  tenantId: string;
}

/** Why the backend refused a refresh token; sent to the client as `error.details.reason`. */
const SESSION_REFRESH_REFUSALS = ['not_found', 'expired', 'revoked', 'already_rotated', 'family_compromised'] as const;
export type SessionRefreshRefusal = (typeof SESSION_REFRESH_REFUSALS)[number];

export type SessionEventType = 'session.refreshed' | 'session.compromised';

export interface SessionEvent extends TokenFamily {
  /** Stays the same on every retry, so receivers can drop repeats. */
  id: string;
  type: SessionEventType;
  occurredAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasStrings<K extends string>(value: Record<string, unknown>, keys: readonly K[]): value is Record<K, string> {
  return keys.every((key) => typeof value[key] === 'string' && value[key] !== '');
}

/** Accepts exactly `{ refreshToken }`; anything else is null. */
export function parseSessionRefreshRequest(value: unknown): SessionRefreshRequest | null {
  if (!isRecord(value) || Object.keys(value).length !== 1) return null;
  const { refreshToken } = value;
  return typeof refreshToken === 'string' && REFRESH_TOKEN.test(refreshToken) ? { refreshToken } : null;
}

/** Picks the token fields and nothing else, so extra backend fields never reach the client. */
export function parseSessionTokens(value: unknown): SessionTokens | null {
  if (!isRecord(value)) return null;
  if (!hasStrings(value, ['accessToken', 'accessTokenExpiresAt', 'refreshToken', 'refreshTokenExpiresAt'])) return null;
  const { accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt } = value;
  return { accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt };
}

export function parseTokenFamily(value: unknown): TokenFamily | null {
  if (!isRecord(value) || !hasStrings(value, ['familyId', 'userId', 'tenantId'])) return null;
  const { familyId, userId, tenantId } = value;
  return { familyId, userId, tenantId };
}

export function parseSessionRefreshRefusal(value: unknown): SessionRefreshRefusal | null {
  return SESSION_REFRESH_REFUSALS.find((refusal) => refusal === value) ?? null;
}

export function parseSessionEvent(value: unknown): SessionEvent | null {
  const family = parseTokenFamily(value);
  if (!family || !isRecord(value) || !hasStrings(value, ['id', 'type', 'occurredAt'])) return null;
  const { id, type, occurredAt } = value;
  if (type !== 'session.refreshed' && type !== 'session.compromised') return null;
  return { id, type, occurredAt, ...family };
}
