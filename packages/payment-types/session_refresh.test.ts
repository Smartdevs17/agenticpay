import { describe, expect, it } from 'vitest';
import {
  parseSessionEvent,
  parseSessionRefreshRefusal,
  parseSessionRefreshRequest,
  parseSessionTokens,
  parseTokenFamily,
  type SessionEvent,
} from './session_refresh';

const REFRESH_TOKEN = 'a'.repeat(64);
const family = { familyId: 'fam-1', userId: 'user-1', tenantId: 'tenant-1' };

describe('session refresh contract', () => {
  it('accepts a request with exactly one well-formed refresh token', () => {
    expect(parseSessionRefreshRequest({ refreshToken: REFRESH_TOKEN })).toEqual({ refreshToken: REFRESH_TOKEN });
  });

  it.each([
    ['nothing', undefined],
    ['null', null],
    ['an array', [REFRESH_TOKEN]],
    ['no token', {}],
    ['a non-string token', { refreshToken: 1 }],
    ['a short token', { refreshToken: 'abc' }],
    ['a non-hex token', { refreshToken: 'z'.repeat(64) }],
    ['a trailing newline', { refreshToken: `${REFRESH_TOKEN}\n` }],
    ['extra fields', { refreshToken: REFRESH_TOKEN, userId: 'someone-else' }],
  ])('refuses a request with %s', (_name, body) => {
    expect(parseSessionRefreshRequest(body)).toBeNull();
  });

  it('keeps only the token fields of a backend reply', () => {
    const tokens = {
      accessToken: 'a.b.c',
      accessTokenExpiresAt: '2026-12-21T00:15:00.000Z',
      refreshToken: REFRESH_TOKEN,
      refreshTokenExpiresAt: '2026-12-28T00:00:00.000Z',
    };
    expect(parseSessionTokens({ ...tokens, family })).toEqual(tokens);
    expect(parseSessionTokens({ ...tokens, refreshToken: undefined })).toBeNull();
    expect(parseSessionTokens('tokens')).toBeNull();
  });

  it('needs every id of a token family', () => {
    expect(parseTokenFamily({ ...family, extra: true })).toEqual(family);
    expect(parseTokenFamily({ ...family, tenantId: '' })).toBeNull();
    expect(parseTokenFamily(undefined)).toBeNull();
  });

  it('knows the refusal reasons and nothing else', () => {
    expect(parseSessionRefreshRefusal('already_rotated')).toBe('already_rotated');
    expect(parseSessionRefreshRefusal('database_down')).toBeNull();
    expect(parseSessionRefreshRefusal(undefined)).toBeNull();
  });

  it('reads back a stored event and refuses unknown types', () => {
    const event: SessionEvent = { id: 'evt-1', type: 'session.refreshed', occurredAt: '2026-12-21T00:00:00.000Z', ...family };
    expect(parseSessionEvent(JSON.parse(JSON.stringify(event)))).toEqual(event);
    expect(parseSessionEvent({ ...event, type: 'session.other' })).toBeNull();
    expect(parseSessionEvent({ ...event, familyId: undefined })).toBeNull();
  });
});
