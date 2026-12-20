import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SESSION_REFRESH_POLICY,
  SessionRefreshError,
  buildSessionRefreshWebhookEnvelope,
  evaluateSessionRefreshWindow,
  validateSubscriber,
  type SessionRecord,
} from './session_refresh.js';

const NOW = 1_800_000_000_000;

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: 'sess_1',
    familyId: 'fam_1',
    orgId: 'org_acme',
    subjectId: 'user_42',
    generation: 2,
    issuedAtMs: NOW - 13 * 60_000,
    expiresAtMs: NOW + 2 * 60_000,
    revoked: false,
    ...overrides,
  };
}

describe('session refresh shared types & policy (#1754)', () => {
  it('rotates within lead window, keeps fresh sessions, expires stale ones, and revokes replays', () => {
    const refresh = evaluateSessionRefreshWindow(makeSession(), { nowMs: NOW });
    expect(refresh).toMatchObject({
      action: 'refresh',
      eventType: 'session.refreshed',
      nextGeneration: 3,
      nextExpiresAtMs: NOW + DEFAULT_SESSION_REFRESH_POLICY.ttlMs,
    });

    const keep = evaluateSessionRefreshWindow(
      makeSession({ expiresAtMs: NOW + 10 * 60_000 }),
      { nowMs: NOW },
    );
    expect(keep.action).toBe('keep');
    expect(
      buildSessionRefreshWebhookEnvelope({
        eventId: 'evt_0',
        session: makeSession(),
        decision: keep,
        occurredAtMs: NOW,
      }),
    ).toBeNull();

    const expired = evaluateSessionRefreshWindow(
      makeSession({ expiresAtMs: NOW - 1 }),
      { nowMs: NOW },
    );
    expect(expired).toMatchObject({
      action: 'reject_expired',
      eventType: 'session.expired',
    });

    const replay = evaluateSessionRefreshWindow(makeSession(), {
      nowMs: NOW,
      presentedGeneration: 1,
    });
    expect(replay).toMatchObject({
      action: 'revoke_replay',
      eventType: 'session.revoked_replay',
    });

    const env = buildSessionRefreshWebhookEnvelope({
      eventId: 'evt_replay',
      session: makeSession(),
      decision: replay,
      occurredAtMs: NOW,
      traceId: 'tr-1',
    });
    expect(env).toMatchObject({
      eventId: 'evt_replay',
      type: 'session.revoked_replay',
      familyId: 'fam_1',
      traceId: 'tr-1',
    });
  });

  it('rejects insecure or private SSRF subscriber endpoints by default', () => {
    expect(() =>
      validateSubscriber({
        subscriberId: 'sub_1',
        orgId: 'org_acme',
        endpointUrl: 'http://hooks.example.com/session',
        signingSecret: 's'.repeat(24),
        events: ['session.refreshed'],
        active: true,
      }),
    ).toThrow(SessionRefreshError);

    expect(() =>
      validateSubscriber({
        subscriberId: 'sub_2',
        orgId: 'org_acme',
        endpointUrl: 'https://169.254.169.254/latest/meta-data',
        signingSecret: 's'.repeat(24),
        events: ['session.refreshed'],
        active: true,
      }),
    ).toThrow(/private\/loopback/);
  });
});
