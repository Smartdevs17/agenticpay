import { describe, expect, it, vi } from 'vitest';
import {
  WEBHOOK_DELIVERY_ID_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_EVENT_TYPE_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TRACE_ID_HEADER,
  WebhookDeliveryFanOutEngine,
  createWebhookDeliveryMiddleware,
  isRetryableHttpStatus,
  matchesWebhookEventPattern,
  signWebhookDeliveryPayload,
  validateWebhookEndpointUrl,
  validateWebhookEventEnvelope,
  verifyWebhookDeliverySignature,
  type MiddlewareRequestLike,
  type WebhookEndpoint,
  type WebhookEventEnvelope,
  type WebhookTransportRequest,
} from './index.js';

const SECRET_A = 'whsec_test_secret_alpha_1234567890';
const SECRET_B = 'whsec_test_secret_beta_0987654321';

function makeEvent(overrides: Partial<WebhookEventEnvelope> = {}): WebhookEventEnvelope {
  return {
    id: 'evt_001',
    type: 'payment.settled',
    tenantId: 'tenant_acme',
    occurredAt: '2026-12-29T12:00:00.000Z',
    payload: { amount: '125.00', currency: 'USDC' },
    ...overrides,
  };
}

function makeEndpoint(overrides: Partial<WebhookEndpoint> = {}): WebhookEndpoint {
  return {
    id: 'ep_1',
    tenantId: 'tenant_acme',
    url: 'https://hooks.acme.example/payments',
    secret: SECRET_A,
    events: ['payment.*'],
    enabled: true,
    ...overrides,
  };
}

describe('webhook_delivery signing & verification', () => {
  it('signs and verifies payload with secret rotation support', () => {
    const raw = JSON.stringify({ id: 'evt_1' });
    const sig = signWebhookDeliveryPayload(SECRET_B, raw, 1_700_000_000);
    expect(verifyWebhookDeliverySignature(sig, raw, [SECRET_A, SECRET_B], 1_700_000_050)).toEqual({
      ok: true,
      timestamp: 1_700_000_000,
    });
  });

  it('rejects stale, mismatched, missing, malformed, and unconfigured signatures', () => {
    const raw = '{"ok":true}';
    const sig = signWebhookDeliveryPayload(SECRET_A, raw, 1_700_000_000);

    expect(verifyWebhookDeliverySignature(sig, raw, [], 1_700_000_000)).toEqual({
      ok: false,
      reason: 'unconfigured',
    });
    expect(verifyWebhookDeliverySignature(undefined, raw, [SECRET_A], 1_700_000_000)).toEqual({
      ok: false,
      reason: 'missing',
    });
    expect(verifyWebhookDeliverySignature('garbage', raw, [SECRET_A], 1_700_000_000)).toEqual({
      ok: false,
      reason: 'malformed',
    });
    expect(verifyWebhookDeliverySignature(sig, raw, [SECRET_A], 1_700_000_500, 300)).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(verifyWebhookDeliverySignature(sig, '{"ok":false}', [SECRET_A], 1_700_000_010)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
  });
});

describe('webhook_delivery validation & routing helpers', () => {
  it('validates HTTPS URLs and blocks insecure or metadata targets', () => {
    expect(validateWebhookEndpointUrl('https://api.partner.example/webhook')).toEqual({
      ok: true,
      normalizedUrl: 'https://api.partner.example/webhook',
    });
    expect(validateWebhookEndpointUrl('http://api.partner.example/webhook').ok).toBe(false);
    expect(validateWebhookEndpointUrl('http://localhost:8080/hook', false).ok).toBe(false);
    expect(validateWebhookEndpointUrl('http://localhost:8080/hook', true).ok).toBe(true);
    expect(validateWebhookEndpointUrl('https://user:pass@api.partner.example/hook').ok).toBe(false);
    expect(validateWebhookEndpointUrl('https://169.254.169.254/latest/meta-data').ok).toBe(false);
    expect(validateWebhookEndpointUrl('file:///etc/passwd').ok).toBe(false);
  });

  it('matches wildcard, prefix, and exact event patterns', () => {
    expect(matchesWebhookEventPattern('payment.settled', ['*'])).toBe(true);
    expect(matchesWebhookEventPattern('payment.settled', ['payment.settled'])).toBe(true);
    expect(matchesWebhookEventPattern('payment.settled', ['payment.*'])).toBe(true);
    expect(matchesWebhookEventPattern('payment.settled', ['refund.*'])).toBe(false);
    expect(matchesWebhookEventPattern('payment_extra.settled', ['payment.*'])).toBe(false);
  });

  it('classifies retryable HTTP statuses accurately', () => {
    expect(isRetryableHttpStatus(408)).toBe(true);
    expect(isRetryableHttpStatus(429)).toBe(true);
    expect(isRetryableHttpStatus(500)).toBe(true);
    expect(isRetryableHttpStatus(503)).toBe(true);
    expect(isRetryableHttpStatus(400)).toBe(false);
    expect(isRetryableHttpStatus(401)).toBe(false);
    expect(isRetryableHttpStatus(404)).toBe(false);
  });

  it('validates event envelopes and enforces payload size caps', () => {
    expect(validateWebhookEventEnvelope(makeEvent()).ok).toBe(true);
    expect(validateWebhookEventEnvelope(makeEvent({ id: '' })).ok).toBe(false);
    expect(validateWebhookEventEnvelope(makeEvent({ type: 'INVALID TYPE' })).ok).toBe(false);
    expect(validateWebhookEventEnvelope(makeEvent({ occurredAt: 'not-a-date' })).ok).toBe(false);
    expect(
      validateWebhookEventEnvelope(
        makeEvent({ payload: { big: 'x'.repeat(2048) } }),
        512,
      ).ok,
    ).toBe(false);
  });
});

describe('WebhookDeliveryFanOutEngine', () => {
  it('fans out to matching enabled tenant endpoints with signed headers', async () => {
    const captured: WebhookTransportRequest[] = [];
    const logs: string[] = [];
    let clock = 1_700_000_000_000;

    const engine = new WebhookDeliveryFanOutEngine({
      transport: async (req) => {
        captured.push(req);
        return { status: 200, body: 'ok' };
      },
      now: () => clock,
      sleep: async () => {},
      log: (line) => logs.push(line),
    });

    const endpoints: WebhookEndpoint[] = [
      makeEndpoint({ id: 'ep_match_1', url: 'https://one.example/hook', events: ['payment.*'] }),
      makeEndpoint({ id: 'ep_match_2', url: 'https://two.example/hook', events: ['*'] }),
      makeEndpoint({ id: 'ep_disabled', enabled: false, url: 'https://off.example/hook' }),
      makeEndpoint({ id: 'ep_other_tenant', tenantId: 'tenant_other', url: 'https://other.example/hook' }),
      makeEndpoint({ id: 'ep_other_event', events: ['refund.created'], url: 'https://refund.example/hook' }),
    ];

    const res = await engine.fanOut(makeEvent({ traceId: 'trace_xyz' }), endpoints);

    expect(res.status).toBe('completed');
    expect(res.totalTargets).toBe(2);
    expect(res.delivered).toBe(2);
    expect(res.failed).toBe(0);
    expect(captured).toHaveLength(2);

    for (const req of captured) {
      expect(req.headers[WEBHOOK_EVENT_ID_HEADER]).toBe('evt_001');
      expect(req.headers[WEBHOOK_EVENT_TYPE_HEADER]).toBe('payment.settled');
      expect(req.headers[WEBHOOK_TRACE_ID_HEADER]).toBe('trace_xyz');
      expect(req.headers[WEBHOOK_DELIVERY_ID_HEADER]).toBe(res.deliveryId);
      const check = verifyWebhookDeliverySignature(
        req.headers[WEBHOOK_SIGNATURE_HEADER],
        req.body,
        [SECRET_A],
        Math.floor(clock / 1000),
      );
      expect(check.ok).toBe(true);
    }

    expect(engine.getMetrics().fanOutsCompleted).toBe(1);
    expect(engine.getMetrics().deliveriesSucceeded).toBe(2);
    expect(logs.some((l) => l.includes('webhook_delivery.fanout_completed'))).toBe(true);
  });

  it('enforces bounded concurrency across fan-out targets', async () => {
    let inFlight = 0;
    let maxInFlight = 0;

    const engine = new WebhookDeliveryFanOutEngine({
      maxConcurrency: 2,
      transport: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return { status: 200 };
      },
    });

    const endpoints = Array.from({ length: 6 }, (_, i) =>
      makeEndpoint({ id: `ep_${i}`, url: `https://sub-${i}.example/hook` }),
    );

    const res = await engine.fanOut(makeEvent(), endpoints);
    expect(res.status).toBe('completed');
    expect(res.delivered).toBe(6);
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });

  it('isolates failing endpoints under partial_failure semantics and captures dead letters', async () => {
    const sleepDelays: number[] = [];
    const engine = new WebhookDeliveryFanOutEngine({
      defaultMaxAttempts: 3,
      baseBackoffMs: 50,
      maxBackoffMs: 200,
      sleep: async (ms) => {
        sleepDelays.push(ms);
      },
      transport: async (req) => {
        if (req.url.includes('good.example')) return { status: 200 };
        if (req.url.includes('flaky.example')) return { status: 503 };
        return { status: 400 };
      },
    });

    const endpoints = [
      makeEndpoint({ id: 'ep_good', url: 'https://good.example/hook' }),
      makeEndpoint({ id: 'ep_flaky', url: 'https://flaky.example/hook' }),
      makeEndpoint({ id: 'ep_bad_400', url: 'https://bad400.example/hook' }),
    ];

    const res = await engine.fanOut(makeEvent(), endpoints);

    expect(res.status).toBe('partial_failure');
    expect(res.delivered).toBe(1);
    expect(res.failed).toBe(2);

    const flaky = res.results.find((r) => r.endpointId === 'ep_flaky')!;
    expect(flaky.attempts).toHaveLength(3);
    expect(flaky.deadLetterId).toBeTruthy();

    const bad400 = res.results.find((r) => r.endpointId === 'ep_bad_400')!;
    expect(bad400.attempts).toHaveLength(1); // Non-retryable 400 stops immediately
    expect(bad400.deadLetterId).toBeTruthy();

    expect(sleepDelays).toEqual([50, 100]);
    expect(engine.getDeadLetters()).toHaveLength(2);
    expect(engine.getMetrics().fanOutsPartialFailure).toBe(1);
    expect(engine.getMetrics().retriesScheduled).toBe(2);
  });

  it('opens per-endpoint circuit breaker after threshold and recovers after cooldown', async () => {
    let clock = 1_700_000_000_000;
    let shouldFail = true;

    const engine = new WebhookDeliveryFanOutEngine({
      defaultMaxAttempts: 1,
      circuitFailureThreshold: 2,
      circuitCooldownMs: 10_000,
      now: () => clock,
      sleep: async () => {},
      transport: async () => {
        if (shouldFail) throw new Error('ECONNREFUSED');
        return { status: 200 };
      },
    });

    const ep = makeEndpoint({ id: 'ep_cb' });

    const r1 = await engine.fanOut(makeEvent({ id: 'evt_1' }), [ep]);
    expect(r1.status).toBe('failed');
    const r2 = await engine.fanOut(makeEvent({ id: 'evt_2' }), [ep]);
    expect(r2.status).toBe('failed');

    // 3rd call within cooldown is shed immediately without invoking transport
    const r3 = await engine.fanOut(makeEvent({ id: 'evt_3' }), [ep]);
    expect(r3.circuitOpen).toBe(1);
    expect(r3.results[0].status).toBe('circuit_open');
    expect(engine.getMetrics().deliveriesCircuitOpen).toBe(1);

    // Advance past cooldown & recover
    clock += 15_000;
    shouldFail = false;
    const r4 = await engine.fanOut(makeEvent({ id: 'evt_4' }), [ep]);
    expect(r4.status).toBe('completed');
    expect(r4.delivered).toBe(1);
  });

  it('deduplicates already-delivered endpoints on replay while retrying failed ones', async () => {
    let ep2Succeeds = false;
    const calls: string[] = [];

    const engine = new WebhookDeliveryFanOutEngine({
      defaultMaxAttempts: 1,
      sleep: async () => {},
      transport: async (req) => {
        calls.push(req.url);
        if (req.url.includes('ep1')) return { status: 200 };
        return ep2Succeeds ? { status: 200 } : { status: 500 };
      },
    });

    const endpoints = [
      makeEndpoint({ id: 'ep1', url: 'https://ep1.example/hook' }),
      makeEndpoint({ id: 'ep2', url: 'https://ep2.example/hook' }),
    ];

    const first = await engine.fanOut(makeEvent({ id: 'evt_replay' }), endpoints);
    expect(first.status).toBe('partial_failure');
    expect(first.delivered).toBe(1);
    expect(first.failed).toBe(1);

    ep2Succeeds = true;
    const second = await engine.fanOut(makeEvent({ id: 'evt_replay' }), endpoints);
    expect(second.status).toBe('completed');
    expect(second.deduplicated).toBe(1);
    expect(second.delivered).toBe(1);
    // ep1 was NOT called a second time
    expect(calls.filter((u) => u.includes('ep1'))).toHaveLength(1);
    expect(calls.filter((u) => u.includes('ep2'))).toHaveLength(2);
  });

  it('returns no_targets when no enabled endpoints match', async () => {
    const engine = new WebhookDeliveryFanOutEngine();
    const res = await engine.fanOut(makeEvent(), []);
    expect(res.status).toBe('no_targets');
    expect(res.totalTargets).toBe(0);
    expect(engine.getMetrics().fanOutsNoTargets).toBe(1);
  });

  it('attaches fan-out dispatcher via Express-compatible middleware and propagates trace id', async () => {
    const capturedHeaders: Record<string, string>[] = [];
    const engine = new WebhookDeliveryFanOutEngine({
      transport: async (req) => {
        capturedHeaders.push(req.headers);
        return { status: 200 };
      },
    });

    const mw = createWebhookDeliveryMiddleware(engine, () => [makeEndpoint()]);
    const req: MiddlewareRequestLike = {
      headers: { [WEBHOOK_TRACE_ID_HEADER]: 'req_trace_42' },
    };
    const responseHeaders: Record<string, string> = {};
    const res = {
      setHeader: (k: string, v: string) => {
        responseHeaders[k] = v;
      },
    };
    const next = vi.fn();

    mw(req, res, next);
    expect(next).toHaveBeenCalledOnce();
    expect(req.webhookDelivery).toBeDefined();

    const fanOut = await req.webhookDelivery!.fanOut(makeEvent());
    expect(fanOut.status).toBe('completed');
    expect(capturedHeaders[0][WEBHOOK_TRACE_ID_HEADER]).toBe('req_trace_42');
    expect(responseHeaders[WEBHOOK_DELIVERY_ID_HEADER]).toBe(fanOut.deliveryId);
  });
});
