import { describe, expect, it } from 'vitest';
import {
  WEBHOOK_SIGNATURE_HEADER,
  signWebhookDeliveryPayload,
  type WebhookEventEnvelope,
} from '../middleware/webhook_delivery/index.js';
import { createWebhookDeliveryService } from './webhook_delivery.js';

const ENDPOINT_SECRET = 'whsec_endpoint_secret_1234567890';
const INGRESS_SECRET = 'whsec_ingress_secret_0987654321';

function makeEvent(overrides: Partial<WebhookEventEnvelope> = {}): WebhookEventEnvelope {
  return {
    id: 'evt_svc_001',
    type: 'invoice.paid',
    tenantId: 'tenant_1',
    occurredAt: '2026-12-29T12:30:00.000Z',
    payload: { invoiceId: 'inv_99', amount: '50.00' },
    ...overrides,
  };
}

describe('WebhookDeliveryService', () => {
  it('registers, toggles, lists, and unregisters tenant endpoints', () => {
    const svc = createWebhookDeliveryService();
    const ep = svc.registerEndpoint({
      id: 'ep_a',
      tenantId: 'tenant_1',
      url: 'https://partner.example/webhooks',
      secret: ENDPOINT_SECRET,
      events: ['invoice.*'],
      enabled: true,
    });
    expect(ep.url).toBe('https://partner.example/webhooks');
    expect(svc.listEndpoints('tenant_1')).toHaveLength(1);
    expect(svc.listEndpoints('tenant_2')).toHaveLength(0);

    const disabled = svc.setEndpointEnabled('ep_a', false);
    expect(disabled?.enabled).toBe(false);
    expect(svc.unregisterEndpoint('ep_a')).toBe(true);
    expect(svc.listEndpoints()).toHaveLength(0);
  });

  it('rejects invalid endpoint URLs and short secrets on registration', () => {
    const svc = createWebhookDeliveryService();
    expect(() =>
      svc.registerEndpoint({
        id: 'ep_bad_url',
        tenantId: 'tenant_1',
        url: 'http://insecure.example/hook',
        secret: ENDPOINT_SECRET,
        events: ['*'],
        enabled: true,
      }),
    ).toThrow(/HTTPS is required/);

    expect(() =>
      svc.registerEndpoint({
        id: 'ep_short_secret',
        tenantId: 'tenant_1',
        url: 'https://secure.example/hook',
        secret: 'too-short',
        events: ['*'],
        enabled: true,
      }),
    ).toThrow(/at least 16 characters/);
  });

  it('returns 200 on full fan-out success, 207 on partial failure, and 502 on total failure', async () => {
    let mode: 'all_ok' | 'partial' | 'all_fail' = 'all_ok';

    const svc = createWebhookDeliveryService({
      defaultMaxAttempts: 1,
      sleep: async () => {},
      transport: async (req) => {
        if (mode === 'all_ok') return { status: 200 };
        if (mode === 'partial') {
          return req.url.includes('ep1') ? { status: 200 } : { status: 500 };
        }
        return { status: 502 };
      },
    });

    svc.registerEndpoint({
      id: 'ep1',
      tenantId: 'tenant_1',
      url: 'https://ep1.example/hook',
      secret: ENDPOINT_SECRET,
      events: ['invoice.*'],
      enabled: true,
    });
    svc.registerEndpoint({
      id: 'ep2',
      tenantId: 'tenant_1',
      url: 'https://ep2.example/hook',
      secret: ENDPOINT_SECRET,
      events: ['invoice.*'],
      enabled: true,
    });

    const okRes = await svc.handleDispatchRequest({
      rawBody: JSON.stringify(makeEvent({ id: 'evt_ok' })),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body.status).toBe('completed');
    expect(okRes.body.delivered).toBe(2);

    mode = 'partial';
    const partialRes = await svc.handleDispatchRequest({
      rawBody: JSON.stringify(makeEvent({ id: 'evt_partial' })),
    });
    expect(partialRes.status).toBe(207);
    expect(partialRes.body.status).toBe('partial_failure');
    expect(partialRes.body.delivered).toBe(1);
    expect(partialRes.body.failed).toBe(1);

    mode = 'all_fail';
    const failRes = await svc.handleDispatchRequest({
      rawBody: JSON.stringify(makeEvent({ id: 'evt_fail' })),
    });
    expect(failRes.status).toBe(502);
    expect(failRes.body.status).toBe('failed');
  });

  it('enforces payload size limits, JSON validation, and ingress HMAC signatures', async () => {
    const nowMs = 1_700_000_000_000;
    const svc = createWebhookDeliveryService({
      maxPayloadBytes: 512,
      ingressSecrets: [INGRESS_SECRET],
      now: () => nowMs,
      transport: async () => ({ status: 200 }),
    });

    const tooLarge = await svc.handleDispatchRequest({
      rawBody: 'a'.repeat(1024),
    });
    expect(tooLarge.status).toBe(413);

    const body = JSON.stringify(makeEvent());
    const unsigned = await svc.handleDispatchRequest({ rawBody: body });
    expect(unsigned.status).toBe(401);

    const badJson = '{broken';
    const badJsonSig = signWebhookDeliveryPayload(INGRESS_SECRET, badJson, Math.floor(nowMs / 1000));
    const invalidJson = await svc.handleDispatchRequest({
      rawBody: badJson,
      headers: { [WEBHOOK_SIGNATURE_HEADER]: badJsonSig },
    });
    expect(invalidJson.status).toBe(400);

    const validSig = signWebhookDeliveryPayload(INGRESS_SECRET, body, Math.floor(nowMs / 1000));
    const ok = await svc.handleDispatchRequest({
      rawBody: body,
      headers: { 'X-Webhook-Signature': validSig },
    });
    expect(ok.status).toBe(200);
  });

  it('redrives dead-lettered deliveries and clears them upon success', async () => {
    let succeed = false;
    const svc = createWebhookDeliveryService({
      defaultMaxAttempts: 1,
      sleep: async () => {},
      transport: async () => (succeed ? { status: 200 } : { status: 500 }),
    });

    svc.registerEndpoint({
      id: 'ep_dlq',
      tenantId: 'tenant_1',
      url: 'https://dlq.example/hook',
      secret: ENDPOINT_SECRET,
      events: ['*'],
      enabled: true,
    });

    const first = await svc.dispatchEvent(makeEvent({ id: 'evt_dlq_1' }));
    expect(first.status).toBe('failed');
    expect(svc.getDeadLetters()).toHaveLength(1);
    const dlqId = svc.getDeadLetters()[0].id;

    succeed = true;
    const redrive = await svc.redriveDeadLetter(dlqId);
    expect(redrive.found).toBe(true);
    expect(redrive.delivered).toBe(true);
    expect(svc.getDeadLetters()).toHaveLength(0);

    const missing = await svc.redriveDeadLetter('nonexistent');
    expect(missing).toEqual({ found: false, delivered: false });
  });
});
