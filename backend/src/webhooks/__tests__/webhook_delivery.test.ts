import { describe, expect, it, vi } from 'vitest';
import {
  WEBHOOK_DELIVERY_ID_HEADER,
  WEBHOOK_DELIVERY_SIGNATURE_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_EVENT_TYPE_HEADER,
  WebhookDeliveryEngine,
  matchesWebhookEvent,
  signWebhookDeliveryPayload,
  validateWebhookUrl,
  verifyWebhookDeliverySignature,
  type WebhookDeliverySpan,
  type WebhookTransportRequest,
} from '../webhook_delivery.js';

const SECRET_A = 'whsec_test_secret_alpha_0123456789abcdef';
const SECRET_B = 'whsec_test_secret_bravo_fedcba9876543210';

describe('webhook_delivery utilities', () => {
  it('validates destination URLs and blocks SSRF private/loopback targets', () => {
    expect(validateWebhookUrl('https://hooks.merchant.example/events').ok).toBe(true);
    expect(validateWebhookUrl('http://hooks.merchant.example/events')).toEqual({
      ok: false,
      error: 'insecure_protocol',
    });
    expect(validateWebhookUrl('https://user:pass@hooks.merchant.example/events')).toEqual({
      ok: false,
      error: 'credentials_not_allowed',
    });
    expect(validateWebhookUrl('https://127.0.0.1/hook')).toEqual({
      ok: false,
      error: 'disallowed_private_host',
    });
    expect(validateWebhookUrl('https://169.254.169.254/latest/meta-data')).toEqual({
      ok: false,
      error: 'disallowed_private_host',
    });
    expect(validateWebhookUrl('https://10.0.0.5/internal')).toEqual({
      ok: false,
      error: 'disallowed_private_host',
    });
    expect(validateWebhookUrl('https://localhost:8080/hook')).toEqual({
      ok: false,
      error: 'disallowed_private_host',
    });
    expect(validateWebhookUrl('http://127.0.0.1:4000/hook', true).ok).toBe(true);
  });

  it('matches exact and wildcard event patterns accurately', () => {
    expect(matchesWebhookEvent('*', 'payment.settled')).toBe(true);
    expect(matchesWebhookEvent('payment.settled', 'payment.settled')).toBe(true);
    expect(matchesWebhookEvent('payment.*', 'payment.settled')).toBe(true);
    expect(matchesWebhookEvent('payment.*', 'payment.refund.completed')).toBe(true);
    expect(matchesWebhookEvent('payment.*', 'invoice.created')).toBe(false);
    expect(matchesWebhookEvent('payment.*.completed', 'payment.refund.completed')).toBe(true);
    expect(matchesWebhookEvent('payment.*.completed', 'payment.refund.failed')).toBe(false);
  });

  it('signs and verifies HMAC-SHA256 payloads with rotation and replay window enforcement', () => {
    const body = JSON.stringify({ id: 'evt_1', amount: '100.00' });
    const sig = signWebhookDeliveryPayload(SECRET_A, body, 1_700_000_000);

    expect(verifyWebhookDeliverySignature(sig, body, [SECRET_B, SECRET_A], 1_700_000_060)).toEqual({
      ok: true,
      timestamp: 1_700_000_000,
    });
    expect(verifyWebhookDeliverySignature(sig, body, [SECRET_A], 1_700_000_500)).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(verifyWebhookDeliverySignature(sig, `${body} `, [SECRET_A], 1_700_000_010)).toEqual({
      ok: false,
      reason: 'mismatch',
    });
    expect(verifyWebhookDeliverySignature(undefined, body, [SECRET_A], 1_700_000_010)).toEqual({
      ok: false,
      reason: 'missing',
    });
    expect(verifyWebhookDeliverySignature(sig, body, [], 1_700_000_010)).toEqual({
      ok: false,
      reason: 'unconfigured',
    });
  });
});

describe('WebhookDeliveryEngine', () => {
  it('fans out concurrently across matching tenant subscriptions and signs every request', async () => {
    let clock = 1_700_000_000_000;
    const requests: WebhookTransportRequest[] = [];
    const spans: WebhookDeliverySpan[] = [];
    const logs: string[] = [];

    const engine = new WebhookDeliveryEngine({
      now: () => clock,
      sleep: async () => {},
      log: (line) => logs.push(line),
      onSpan: (span) => spans.push(span),
      transport: async (req) => {
        requests.push(req);
        clock += 5;
        return { status: 202 };
      },
    });

    engine.registerSubscription({
      id: 'sub_pay',
      tenantId: 'tenant_1',
      url: 'https://a.example.com/webhooks',
      secret: SECRET_A,
      events: ['payment.*'],
    });
    engine.registerSubscription({
      id: 'sub_all',
      tenantId: 'tenant_1',
      url: 'https://b.example.com/webhooks',
      secret: SECRET_B,
      events: ['*'],
    });
    engine.registerSubscription({
      id: 'sub_other_tenant',
      tenantId: 'tenant_2',
      url: 'https://c.example.com/webhooks',
      secret: SECRET_A,
      events: ['*'],
    });
    engine.registerSubscription({
      id: 'sub_disabled',
      tenantId: 'tenant_1',
      url: 'https://d.example.com/webhooks',
      secret: SECRET_A,
      events: ['*'],
      enabled: false,
    });

    const report = await engine.dispatch({
      id: 'evt_fanout_1',
      type: 'payment.settled',
      tenantId: 'tenant_1',
      payload: { invoiceId: 'inv_42', amount: '250.00' },
      traceId: 'trace_abc',
    });

    expect(report.matchedSubscriptions).toBe(2);
    expect(report.succeeded).toBe(2);
    expect(report.failed).toBe(0);
    expect(requests).toHaveLength(2);

    for (const req of requests) {
      expect(req.headers[WEBHOOK_EVENT_ID_HEADER]).toBe('evt_fanout_1');
      expect(req.headers[WEBHOOK_EVENT_TYPE_HEADER]).toBe('payment.settled');
      expect(req.headers[WEBHOOK_DELIVERY_ID_HEADER]).toMatch(/^dlv_/);
      expect(req.headers['x-trace-id']).toBe('trace_abc');
      const secret = req.url.includes('a.example.com') ? SECRET_A : SECRET_B;
      const verified = verifyWebhookDeliverySignature(
        req.headers[WEBHOOK_DELIVERY_SIGNATURE_HEADER],
        req.body,
        [secret],
        Math.floor(clock / 1000),
      );
      expect(verified.ok).toBe(true);
    }

    expect(spans.some((s) => s.name === 'webhook_delivery.fanout' && s.status === 'ok')).toBe(true);
    expect(logs.some((l) => l.includes('webhook_fanout_completed'))).toBe(true);

    // Re-dispatching the same event id is idempotently deduplicated
    const replayReport = await engine.dispatch({
      id: 'evt_fanout_1',
      type: 'payment.settled',
      tenantId: 'tenant_1',
      payload: { invoiceId: 'inv_42', amount: '250.00' },
    });
    expect(replayReport.deduplicated).toBe(2);
    expect(requests).toHaveLength(2);
    expect(engine.getMetrics().deliveriesDeduplicated).toBe(2);
  });

  it('isolates partial failures, retries transient 5xx/429 with Retry-After, and fails fast on 400', async () => {
    const sleepCalls: number[] = [];
    const attemptsByUrl = new Map<string, number>();

    const engine = new WebhookDeliveryEngine({
      baseBackoffMs: 100,
      maxBackoffMs: 2_000,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      log: () => {},
      transport: async (req) => {
        const count = (attemptsByUrl.get(req.url) ?? 0) + 1;
        attemptsByUrl.set(req.url, count);

        if (req.url.includes('flaky.example.com')) {
          if (count === 1) return { status: 429, headers: { 'retry-after': '1' } };
          if (count === 2) return { status: 503 };
          return { status: 200 };
        }
        if (req.url.includes('badreq.example.com')) {
          return { status: 400 };
        }
        return { status: 200 };
      },
    });

    engine.registerSubscription({
      id: 'sub_flaky',
      tenantId: 't1',
      url: 'https://flaky.example.com/hook',
      secret: SECRET_A,
      events: ['order.*'],
      maxRetries: 3,
    });
    engine.registerSubscription({
      id: 'sub_badreq',
      tenantId: 't1',
      url: 'https://badreq.example.com/hook',
      secret: SECRET_A,
      events: ['order.*'],
      maxRetries: 3,
    });

    const report = await engine.dispatch({
      id: 'evt_partial_1',
      type: 'order.paid',
      tenantId: 't1',
      payload: { orderId: 'ord_1' },
    });

    expect(report.succeeded).toBe(1);
    expect(report.failed).toBe(1);
    expect(attemptsByUrl.get('https://flaky.example.com/hook')).toBe(3);
    expect(attemptsByUrl.get('https://badreq.example.com/hook')).toBe(1); // fast-fail on 400
    expect(sleepCalls).toEqual([1000, 200]); // Retry-After: 1s then exponential 200ms
    expect(engine.getDeadLetters('t1')).toHaveLength(1);
  });

  it('opens per-subscription circuit breaker on repeated failures, recovers after cooldown, and replays DLQ', async () => {
    let clock = 1_700_000_000_000;
    let healthy = false;

    const transport = vi.fn(async () => {
      if (!healthy) throw new Error('ECONNREFUSED');
      return { status: 200 };
    });

    const engine = new WebhookDeliveryEngine({
      now: () => clock,
      sleep: async () => {},
      log: () => {},
      transport,
    });

    engine.registerSubscription({
      id: 'sub_cb',
      tenantId: 't_cb',
      url: 'https://cb.example.com/hook',
      secret: SECRET_A,
      events: ['payout.sent'],
      maxRetries: 0,
      circuitBreakerThreshold: 2,
      circuitBreakerCooldownMs: 10_000,
    });

    // 2 consecutive failures open the circuit
    await engine.dispatch({ id: 'e1', type: 'payout.sent', tenantId: 't_cb', payload: {} });
    await engine.dispatch({ id: 'e2', type: 'payout.sent', tenantId: 't_cb', payload: {} });

    const subsOpen = engine.listSubscriptions('t_cb');
    expect(subsOpen[0].circuitState).toBe('open');
    expect(subsOpen[0].secretPreview).toContain('***');
    expect('secret' in subsOpen[0]).toBe(false);

    // Within cooldown -> skipped without calling transport
    const skippedReport = await engine.dispatch({ id: 'e3', type: 'payout.sent', tenantId: 't_cb', payload: {} });
    expect(skippedReport.skipped).toBe(1);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(engine.getMetrics().circuitOpenSkips).toBe(1);

    // Advance past cooldown and restore endpoint health -> half-open probe succeeds and closes circuit
    clock += 15_000;
    healthy = true;
    const recoveredReport = await engine.dispatch({ id: 'e4', type: 'payout.sent', tenantId: 't_cb', payload: {} });
    expect(recoveredReport.succeeded).toBe(1);
    expect(engine.listSubscriptions('t_cb')[0].circuitState).toBe('closed');

    // Replay DLQ entry from e1 -> succeeds and removes from DLQ
    const dlqBefore = engine.getDeadLetters('t_cb');
    expect(dlqBefore).toHaveLength(2);
    const replayed = await engine.replayDeadLetter(dlqBefore[0].deliveryId);
    expect(replayed?.status).toBe('delivered');
    expect(engine.getDeadLetters('t_cb')).toHaveLength(1);
    expect(engine.getMetrics().deadLetterReplayed).toBe(1);
  });
});
