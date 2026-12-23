/**
 * Webhook Delivery Middleware & Event Subscription Routing (#1717).
 *
 * Validates outbound webhook delivery requests, enforces endpoint HTTPS/host
 * safety policies, computes deterministic HMAC-SHA256 signatures, and prepares
 * signed fan-out envelopes for registered tenant subscribers.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export interface WebhookEndpointConfig {
  readonly endpointId: string;
  readonly tenantId: string;
  readonly url: string;
  readonly subscribedEvents: readonly string[];
  readonly enabled: boolean;
  readonly signingMaterial: string;
  readonly maxRetries?: number;
  readonly timeoutMs?: number;
}

export interface WebhookOutboundEvent {
  readonly eventId: string;
  readonly tenantId: string;
  readonly eventType: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAtMs: number;
}

export interface SignedWebhookEnvelope {
  readonly deliveryId: string;
  readonly endpointId: string;
  readonly url: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly timestampSec: number;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

export function validateWebhookEndpointUrl(rawUrl: string): { valid: boolean; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { valid: false, reason: 'Malformed webhook URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, reason: 'Webhook endpoint must use https://' };
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { valid: false, reason: 'Loopback and private local hostnames are blocked' };
  }
  return { valid: true };
}

export function signWebhookPayload(
  timestampSec: number,
  body: string,
  signingMaterial: string,
): string {
  const mac = createHmac('sha256', signingMaterial)
    .update(`${timestampSec}.${body}`)
    .digest('hex');
  return `t=${timestampSec},v1=${mac}`;
}

export function verifyWebhookSignature(
  headerValue: string,
  body: string,
  signingMaterial: string,
  options: { nowSec?: number; toleranceSec?: number } = {},
): boolean {
  const parts = Object.fromEntries(
    headerValue
      .split(',')
      .map((kv) => kv.trim().split('='))
      .filter((pair) => pair.length === 2),
  );
  const ts = Number(parts.t);
  const sig = parts.v1;
  if (!Number.isInteger(ts) || !sig || !/^[0-9a-f]{64}$/i.test(sig)) {
    return false;
  }
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = options.toleranceSec ?? 300;
  if (Math.abs(nowSec - ts) > toleranceSec) {
    return false;
  }
  const expected = createHmac('sha256', signingMaterial)
    .update(`${ts}.${body}`)
    .digest('hex');
  const a = Buffer.from(sig, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function matchesWebhookEvent(subscribed: readonly string[], eventType: string): boolean {
  for (const pattern of subscribed) {
    if (pattern === '*' || pattern === eventType) return true;
    if (pattern.endsWith('.*')) {
      const prefix = pattern.slice(0, -1);
      if (eventType.startsWith(prefix)) return true;
    }
  }
  return false;
}

export function buildSignedFanOutEnvelopes(
  event: WebhookOutboundEvent,
  endpoints: readonly WebhookEndpointConfig[],
  clock: () => number = () => Date.now(),
): { envelopes: SignedWebhookEnvelope[]; skippedEndpoints: Array<{ endpointId: string; reason: string }> } {
  const envelopes: SignedWebhookEnvelope[] = [];
  const skippedEndpoints: Array<{ endpointId: string; reason: string }> = [];
  const timestampSec = Math.floor(clock() / 1000);
  const body = JSON.stringify({
    id: event.eventId,
    tenantId: event.tenantId,
    type: event.eventType,
    createdAtMs: event.createdAtMs,
    data: event.payload,
  });

  for (const ep of endpoints) {
    if (ep.tenantId !== event.tenantId) continue;
    if (!ep.enabled) {
      skippedEndpoints.push({ endpointId: ep.endpointId, reason: 'disabled' });
      continue;
    }
    if (!matchesWebhookEvent(ep.subscribedEvents, event.eventType)) {
      continue;
    }
    const check = validateWebhookEndpointUrl(ep.url);
    if (!check.valid) {
      skippedEndpoints.push({ endpointId: ep.endpointId, reason: check.reason ?? 'invalid_url' });
      continue;
    }
    const deliveryId = `${event.eventId}:${ep.endpointId}`;
    const signature = signWebhookPayload(timestampSec, body, ep.signingMaterial);
    envelopes.push({
      deliveryId,
      endpointId: ep.endpointId,
      url: ep.url,
      eventId: event.eventId,
      eventType: event.eventType,
      timestampSec,
      body,
      headers: {
        'content-type': 'application/json',
        'x-agenticpay-event-id': event.eventId,
        'x-agenticpay-delivery-id': deliveryId,
        'x-agenticpay-signature': signature,
      },
    });
  }

  return { envelopes, skippedEndpoints };
}
