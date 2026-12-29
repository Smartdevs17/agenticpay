/**
 * Webhook delivery service & fan-out HTTP dispatch handler (#1717).
 *
 * Manages tenant webhook subscriptions, exposes a validated HTTP dispatch
 * surface for triggering fan-out deliveries (with optional HMAC ingress
 * verification), and supports dead-letter redrive.
 */

import {
  DEFAULT_MAX_PAYLOAD_BYTES,
  MIN_WEBHOOK_SECRET_LENGTH,
  WEBHOOK_SIGNATURE_HEADER,
  WebhookDeliveryFanOutEngine,
  validateWebhookEndpointUrl,
  validateWebhookEventEnvelope,
  verifyWebhookDeliverySignature,
  type DeadLetterRecord,
  type WebhookDeliveryEngineOptions,
  type WebhookDeliveryMetrics,
  type WebhookEndpoint,
  type WebhookEventEnvelope,
  type WebhookFanOutResult,
} from '../middleware/webhook_delivery/index.js';

export type WebhookDispatchHttpStatus = 200 | 207 | 400 | 401 | 404 | 413 | 502;

export interface WebhookDispatchHttpRequest {
  rawBody: string;
  headers?: Readonly<Record<string, string | undefined>>;
}

export interface WebhookDispatchHttpResponse {
  status: WebhookDispatchHttpStatus;
  body: Record<string, unknown>;
}

export interface WebhookDeliveryServiceOptions extends WebhookDeliveryEngineOptions {
  /** Optional ingress HMAC secrets for authenticating external dispatch callers. */
  ingressSecrets?: readonly string[];
  ingressToleranceSeconds?: number;
}

export class WebhookDeliveryService {
  readonly engine: WebhookDeliveryFanOutEngine;
  private readonly endpoints = new Map<string, WebhookEndpoint>();
  private readonly allowLocalhost: boolean;
  private readonly maxPayloadBytes: number;
  private readonly ingressSecrets: readonly string[];
  private readonly ingressToleranceSeconds?: number;
  private readonly now: () => number;

  constructor(options: WebhookDeliveryServiceOptions = {}) {
    this.engine = new WebhookDeliveryFanOutEngine(options);
    this.allowLocalhost = options.allowLocalhost ?? false;
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
    this.ingressSecrets = options.ingressSecrets ?? [];
    this.ingressToleranceSeconds = options.ingressToleranceSeconds;
    this.now = options.now ?? (() => Date.now());
  }

  registerEndpoint(endpoint: WebhookEndpoint): WebhookEndpoint {
    if (!endpoint.id?.trim()) {
      throw new Error('Endpoint id is required');
    }
    if (!endpoint.tenantId?.trim()) {
      throw new Error('Endpoint tenantId is required');
    }
    if (!endpoint.secret || endpoint.secret.length < MIN_WEBHOOK_SECRET_LENGTH) {
      throw new Error(
        `Endpoint secret must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters`,
      );
    }
    if (!Array.isArray(endpoint.events) || endpoint.events.length === 0) {
      throw new Error('Endpoint must subscribe to at least one event pattern');
    }

    const urlCheck = validateWebhookEndpointUrl(endpoint.url, this.allowLocalhost);
    if (!urlCheck.ok) {
      throw new Error(`Invalid webhook endpoint URL: ${urlCheck.reason}`);
    }

    const normalized: WebhookEndpoint = {
      ...endpoint,
      url: urlCheck.normalizedUrl,
      events: [...endpoint.events],
    };
    this.endpoints.set(normalized.id, normalized);
    return normalized;
  }

  unregisterEndpoint(endpointId: string): boolean {
    return this.endpoints.delete(endpointId);
  }

  setEndpointEnabled(endpointId: string, enabled: boolean): WebhookEndpoint | null {
    const existing = this.endpoints.get(endpointId);
    if (!existing) return null;
    const updated: WebhookEndpoint = { ...existing, enabled };
    this.endpoints.set(endpointId, updated);
    return updated;
  }

  listEndpoints(tenantId?: string): WebhookEndpoint[] {
    const all = Array.from(this.endpoints.values());
    if (!tenantId) return all;
    return all.filter((ep) => ep.tenantId === tenantId);
  }

  async dispatchEvent(event: WebhookEventEnvelope): Promise<WebhookFanOutResult> {
    const tenantEndpoints = this.listEndpoints(event.tenantId);
    return this.engine.fanOut(event, tenantEndpoints);
  }

  /**
   * Handles an HTTP webhook fan-out dispatch request:
   * - 413 when rawBody exceeds maxPayloadBytes
   * - 401 when ingressSecrets are configured and signature verification fails
   * - 400 when JSON or event envelope validation fails
   * - 200 when fan-out completed cleanly (or no_targets)
   * - 207 Multi-Status on partial_failure
   * - 502 Bad Gateway when all target deliveries failed
   */
  async handleDispatchRequest(
    request: WebhookDispatchHttpRequest,
  ): Promise<WebhookDispatchHttpResponse> {
    const rawBody = request.rawBody ?? '';
    if (Buffer.byteLength(rawBody, 'utf8') > this.maxPayloadBytes) {
      return {
        status: 413,
        body: { error: { code: 'payload_too_large', maxBytes: this.maxPayloadBytes } },
      };
    }

    if (this.ingressSecrets.length > 0) {
      const sigHeader = findHeaderCaseInsensitive(request.headers, WEBHOOK_SIGNATURE_HEADER);
      const verification = verifyWebhookDeliverySignature(
        sigHeader,
        rawBody,
        this.ingressSecrets,
        Math.floor(this.now() / 1000),
        this.ingressToleranceSeconds,
      );
      if (!verification.ok) {
        return {
          status: 401,
          body: { error: { code: 'invalid_signature', reason: verification.reason } },
        };
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return {
        status: 400,
        body: { error: { code: 'invalid_json', message: 'Request body must be valid JSON' } },
      };
    }

    const envelope = parsed as WebhookEventEnvelope;
    const validation = validateWebhookEventEnvelope(envelope, this.maxPayloadBytes);
    if (!validation.ok) {
      return {
        status: 400,
        body: { error: { code: 'invalid_event', message: validation.error } },
      };
    }

    const fanOutResult = await this.dispatchEvent(envelope);
    const status: WebhookDispatchHttpStatus =
      fanOutResult.status === 'partial_failure'
        ? 207
        : fanOutResult.status === 'failed'
          ? 502
          : 200;

    return {
      status,
      body: {
        deliveryId: fanOutResult.deliveryId,
        eventId: fanOutResult.eventId,
        status: fanOutResult.status,
        totalTargets: fanOutResult.totalTargets,
        delivered: fanOutResult.delivered,
        failed: fanOutResult.failed,
        circuitOpen: fanOutResult.circuitOpen,
        deduplicated: fanOutResult.deduplicated,
        skipped: fanOutResult.skipped,
        durationMs: fanOutResult.durationMs,
        results: fanOutResult.results,
      },
    };
  }

  /**
   * Redrives a single dead-lettered delivery to its original endpoint.
   * Removes the dead-letter entry if redrive succeeds.
   */
  async redriveDeadLetter(deadLetterId: string): Promise<{
    found: boolean;
    delivered: boolean;
    result?: WebhookFanOutResult;
  }> {
    const dlq = this.engine.getDeadLetters().find((d) => d.id === deadLetterId);
    if (!dlq) {
      return { found: false, delivered: false };
    }

    const endpoint = this.endpoints.get(dlq.endpointId);
    if (!endpoint) {
      return { found: true, delivered: false };
    }

    this.engine.resetCircuit(endpoint.id);
    const redriveEvent: WebhookEventEnvelope = {
      ...dlq.event,
      idempotencyKey: `${dlq.event.idempotencyKey ?? dlq.event.id}:redrive:${deadLetterId}`,
    };
    const result = await this.engine.fanOut(redriveEvent, [{ ...endpoint, enabled: true }]);
    const delivered = result.delivered > 0;
    if (delivered) {
      this.engine.removeDeadLetter(deadLetterId);
    }

    return { found: true, delivered, result };
  }

  getMetrics(): Readonly<WebhookDeliveryMetrics> {
    return this.engine.getMetrics();
  }

  getDeadLetters(): readonly DeadLetterRecord[] {
    return this.engine.getDeadLetters();
  }
}

function findHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | undefined>> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

export function createWebhookDeliveryService(
  options: WebhookDeliveryServiceOptions = {},
): WebhookDeliveryService {
  return new WebhookDeliveryService(options);
}
