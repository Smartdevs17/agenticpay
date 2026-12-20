import { describe, expect, it } from 'vitest';
import {
  SESSION_WEBHOOK_SIGNATURE_HEADER,
  SessionRefreshFanoutJob,
  verifySessionWebhookBody,
  type WebhookDeliveryRequest,
} from './index.js';
import type { SessionRecord } from '../../../../packages/payment-types/session_refresh.js';

const NOW = 1_800_000_000_000;

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    sessionId: 'sess_100',
    familyId: 'fam_100',
    orgId: 'org_acme',
    subjectId: 'usr_1',
    generation: 1,
    issuedAtMs: NOW - 13 * 60_000,
    expiresAtMs: NOW + 2 * 60_000,
    revoked: false,
    ...overrides,
  };
}

describe('session refresh webhook fan-out job (#1754)', () => {
  it('fans out signed webhooks with subscriber isolation, retries transient 5xx, and dead-letters exhausted targets', async () => {
    let clock = NOW;
    const requests: WebhookDeliveryRequest[] = [];
    const logs: string[] = [];

    const job = new SessionRefreshFanoutJob({
      now: () => clock,
      maxAttempts: 2,
      baseBackoffMs: 1_000,
      log: (line) => logs.push(line),
      transport: async (req) => {
        requests.push(req);
        if (req.url.includes('healthy')) return { status: 200 };
        if (req.url.includes('flaky')) {
          return req.attempt === 1
            ? { status: 503, error: 'upstream busy' }
            : { status: 200 };
        }
        return { status: 500, error: 'down' };
      },
    });

    const healthySecret = 'h'.repeat(32);
    job.registerSubscriber({
      subscriberId: 'sub_healthy',
      orgId: 'org_acme',
      endpointUrl: 'https://healthy.example.com/hook',
      signingSecret: healthySecret,
      events: ['session.refreshed'],
      active: true,
    });
    job.registerSubscriber({
      subscriberId: 'sub_flaky',
      orgId: 'org_acme',
      endpointUrl: 'https://flaky.example.com/hook',
      signingSecret: 'f'.repeat(32),
      events: ['session.refreshed'],
      active: true,
    });
    job.registerSubscriber({
      subscriberId: 'sub_dead',
      orgId: 'org_acme',
      endpointUrl: 'https://dead.example.com/hook',
      signingSecret: 'd'.repeat(32),
      events: ['session.refreshed'],
      active: true,
    });
    // Different org subscriber must never receive org_acme events.
    job.registerSubscriber({
      subscriberId: 'sub_other_org',
      orgId: 'org_other',
      endpointUrl: 'https://other.example.com/hook',
      signingSecret: 'o'.repeat(32),
      events: ['session.refreshed'],
      active: true,
    });

    const report = await job.processSession(makeSession(), {
      eventId: 'evt_ref_1',
      traceId: 'tr-fanout',
    });

    expect(report.session.generation).toBe(2);
    expect(report.delivered).toBe(1);
    expect(report.retrying).toBe(2);
    expect(report.deadLettered).toBe(0);

    const healthyReq = requests.find((r) => r.url.includes('healthy'))!;
    expect(
      verifySessionWebhookBody(
        healthySecret,
        healthyReq.body,
        healthyReq.headers[SESSION_WEBHOOK_SIGNATURE_HEADER],
      ),
    ).toBe(true);
    expect(requests.some((r) => r.url.includes('other'))).toBe(false);

    // Advance clock past backoff window and flush retries.
    clock += 1_500;
    const retryResults = await job.processDueRetries();
    expect(retryResults).toHaveLength(2);
    expect(
      retryResults.find((r) => r.subscriberId === 'sub_flaky')?.status,
    ).toBe('delivered');
    expect(
      retryResults.find((r) => r.subscriberId === 'sub_dead')?.status,
    ).toBe('dead_lettered');
    expect(job.getDeadLetters()).toHaveLength(1);
    expect(job.getPendingRetries()).toHaveLength(0);

    // Replaying the same eventId skips already-delivered subscribers.
    const replay = await job.processSession(makeSession(), {
      eventId: 'evt_ref_1',
    });
    expect(replay.skippedDuplicate).toBe(2);
    expect(logs.some((l) => l.includes('session_refresh.fanout_completed'))).toBe(
      true,
    );
  });

  it('revokes session family on stale refresh-token replay and notifies replay subscribers', async () => {
    const received: string[] = [];
    const job = new SessionRefreshFanoutJob({
      now: () => NOW,
      log: () => {},
      transport: async (req) => {
        received.push(JSON.parse(req.body).type as string);
        return { status: 204 };
      },
    });
    job.registerSubscriber({
      subscriberId: 'sub_sec',
      orgId: 'org_acme',
      endpointUrl: 'https://sec.example.com/alerts',
      signingSecret: 'k'.repeat(32),
      events: ['session.revoked_replay'],
      active: true,
    });

    const report = await job.processSession(makeSession({ generation: 5 }), {
      eventId: 'evt_replay_1',
      presentedGeneration: 3,
    });
    expect(report.session.revoked).toBe(true);
    expect(report.delivered).toBe(1);
    expect(received).toEqual(['session.revoked_replay']);
  });
});
