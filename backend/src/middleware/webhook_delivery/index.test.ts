import express from 'express';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  WEBHOOK_DELIVERY_SIGNATURE_HEADER,
  captureWebhookDeliveryRawBody,
  createWebhookDeliveryRouter,
  signWebhookDeliveryPayload,
  verifyWebhookDeliveryMiddleware,
  type WebhookTransportRequest,
} from './index.js';

const SECRET_A = 'whsec_middleware_alpha_0123456789abcdef';
const SECRET_B = 'whsec_middleware_bravo_fedcba9876543210';

async function startServer(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

describe('webhook_delivery Express middleware & router', () => {
  let server: http.Server;
  let baseUrl: string;
  let failSecond = false;
  const outbound: WebhookTransportRequest[] = [];

  beforeAll(async () => {
    const app = express();
    const { router } = createWebhookDeliveryRouter({
      sleep: async () => {},
      log: () => {},
      transport: async (req) => {
        outbound.push(req);
        if (failSecond && req.url.includes('beta.example.com')) {
          return { status: 500 };
        }
        return { status: 200 };
      },
    });
    app.use('/api/webhooks', router);

    app.post(
      '/inbound',
      express.json({ verify: captureWebhookDeliveryRawBody, limit: '64kb' }),
      verifyWebhookDeliveryMiddleware({ secrets: [SECRET_A] }),
      (req, res) => {
        res.status(200).json({ ok: true, verifiedAt: req.webhookDeliveryVerified?.timestamp });
      },
    );

    const started = await startServer(app);
    server = started.server;
    baseUrl = started.baseUrl;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('registers subscriptions, redacts secrets, and rejects unsafe SSRF URLs', async () => {
    const badRes = await fetch(`${baseUrl}/api/webhooks/subscriptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tenantId: 'tenant_http',
        url: 'https://127.0.0.1/evil',
        secret: SECRET_A,
        events: ['payment.*'],
      }),
    });
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as { error: { code: string } };
    expect(badJson.error.code).toBe('disallowed_private_host');

    const okA = await fetch(`${baseUrl}/api/webhooks/subscriptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'sub_alpha',
        tenantId: 'tenant_http',
        url: 'https://alpha.example.com/hook',
        secret: SECRET_A,
        events: ['payment.*'],
        maxRetries: 0,
      }),
    });
    expect(okA.status).toBe(201);
    const subA = (await okA.json()) as { subscription: Record<string, unknown> };
    expect(subA.subscription.secret).toBeUndefined();
    expect(String(subA.subscription.secretPreview)).toContain('***');

    const okB = await fetch(`${baseUrl}/api/webhooks/subscriptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'sub_beta',
        tenantId: 'tenant_http',
        url: 'https://beta.example.com/hook',
        secret: SECRET_B,
        events: ['payment.settled'],
        maxRetries: 0,
      }),
    });
    expect(okB.status).toBe(201);
  });

  it('returns 200 on full fan-out, 207 on partial failure with DLQ replay, and exposes metrics', async () => {
    failSecond = false;
    const fullRes = await fetch(`${baseUrl}/api/webhooks/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'req_trace_1' },
      body: JSON.stringify({
        id: 'evt_http_ok',
        type: 'payment.settled',
        tenantId: 'tenant_http',
        payload: { amount: '99.00' },
      }),
    });
    expect(fullRes.status).toBe(200);
    const fullJson = (await fullRes.json()) as { report: { succeeded: number; traceId: string } };
    expect(fullJson.report.succeeded).toBe(2);
    expect(fullJson.report.traceId).toBe('req_trace_1');

    failSecond = true;
    const partialRes = await fetch(`${baseUrl}/api/webhooks/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'evt_http_partial',
        type: 'payment.settled',
        tenantId: 'tenant_http',
        payload: { amount: '50.00' },
      }),
    });
    expect(partialRes.status).toBe(207);

    const dlqRes = await fetch(`${baseUrl}/api/webhooks/dlq?tenantId=tenant_http`);
    const dlqJson = (await dlqRes.json()) as { entries: Array<{ deliveryId: string }> };
    expect(dlqJson.entries).toHaveLength(1);

    failSecond = false;
    const replayRes = await fetch(`${baseUrl}/api/webhooks/dlq/${dlqJson.entries[0].deliveryId}/replay`, {
      method: 'POST',
    });
    expect(replayRes.status).toBe(200);

    const metricsRes = await fetch(`${baseUrl}/api/webhooks/metrics`);
    const metricsJson = (await metricsRes.json()) as { metrics: { eventsDispatched: number; deadLetterReplayed: number } };
    expect(metricsJson.metrics.eventsDispatched).toBe(2);
    expect(metricsJson.metrics.deadLetterReplayed).toBe(1);
  });

  it('verifies inbound signed webhook deliveries and rejects forged signatures', async () => {
    const rawBody = JSON.stringify({ id: 'evt_in_1', type: 'payment.settled' });
    const nowSec = Math.floor(Date.now() / 1000);
    const validSig = signWebhookDeliveryPayload(SECRET_A, rawBody, nowSec);

    const okRes = await fetch(`${baseUrl}/inbound`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [WEBHOOK_DELIVERY_SIGNATURE_HEADER]: validSig,
      },
      body: rawBody,
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as { ok: boolean; verifiedAt: number };
    expect(okJson.ok).toBe(true);
    expect(okJson.verifiedAt).toBe(nowSec);

    const badRes = await fetch(`${baseUrl}/inbound`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [WEBHOOK_DELIVERY_SIGNATURE_HEADER]: signWebhookDeliveryPayload(SECRET_B, rawBody, nowSec),
      },
      body: rawBody,
    });
    expect(badRes.status).toBe(401);
  });
});
