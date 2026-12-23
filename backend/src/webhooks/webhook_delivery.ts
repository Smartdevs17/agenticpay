/**
 * Multi-Subscriber Webhook Delivery Fan-Out Dispatcher (#1717).
 *
 * Fans out outbound webhook events across matching tenant endpoints with bounded
 * concurrency, per-endpoint retry isolation, dead-letter recording, and telemetry.
 */

import {
  buildSignedFanOutEnvelopes,
  type SignedWebhookEnvelope,
  type WebhookEndpointConfig,
  type WebhookOutboundEvent,
} from '../middleware/webhook_delivery/index';

export interface WebhookHttpDispatcher {
  send(envelope: SignedWebhookEnvelope): Promise<{ statusCode: number }>;
}

export interface EndpointDeliveryOutcome {
  readonly deliveryId: string;
  readonly endpointId: string;
  readonly status: 'delivered' | 'failed';
  readonly attempts: number;
  readonly statusCode?: number;
  readonly error?: string;
}

export interface WebhookFanOutResult {
  readonly eventId: string;
  readonly tenantId: string;
  readonly totalTargets: number;
  readonly deliveredCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
  readonly outcomes: readonly EndpointDeliveryOutcome[];
}

export interface WebhookFanOutTelemetry {
  readonly type: 'webhook.fanout.completed' | 'webhook.delivery.dead_lettered';
  readonly eventId: string;
  readonly tenantId: string;
  readonly deliveredCount?: number;
  readonly failedCount?: number;
  readonly endpointId?: string;
}

export class WebhookFanOutDispatcher {
  private readonly http: WebhookHttpDispatcher;
  private readonly maxConcurrency: number;
  private readonly defaultMaxRetries: number;
  private readonly clock: () => number;
  private readonly onTelemetry?: (event: WebhookFanOutTelemetry) => void;
  private readonly deadLetters: Array<{ envelope: SignedWebhookEnvelope; reason: string; failedAtMs: number }> = [];

  constructor(options: {
    http: WebhookHttpDispatcher;
    maxConcurrency?: number;
    defaultMaxRetries?: number;
    clock?: () => number;
    onTelemetry?: (event: WebhookFanOutTelemetry) => void;
  }) {
    this.http = options.http;
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? 5);
    this.defaultMaxRetries = Math.max(0, options.defaultMaxRetries ?? 2);
    this.clock = options.clock ?? (() => Date.now());
    this.onTelemetry = options.onTelemetry;
  }

  async fanOut(
    event: WebhookOutboundEvent,
    endpoints: readonly WebhookEndpointConfig[],
  ): Promise<WebhookFanOutResult> {
    const { envelopes, skippedEndpoints } = buildSignedFanOutEnvelopes(event, endpoints, this.clock);
    const retryByEndpoint = new Map(endpoints.map((ep) => [ep.endpointId, ep.maxRetries ?? this.defaultMaxRetries]));
    const outcomes: EndpointDeliveryOutcome[] = [];

    for (let i = 0; i < envelopes.length; i += this.maxConcurrency) {
      const batch = envelopes.slice(i, i + this.maxConcurrency);
      const batchResults = await Promise.all(
        batch.map((env) => this.deliverWithRetry(env, retryByEndpoint.get(env.endpointId) ?? this.defaultMaxRetries)),
      );
      outcomes.push(...batchResults);
    }

    const deliveredCount = outcomes.filter((o) => o.status === 'delivered').length;
    const failedCount = outcomes.length - deliveredCount;

    this.onTelemetry?.({
      type: 'webhook.fanout.completed',
      eventId: event.eventId,
      tenantId: event.tenantId,
      deliveredCount,
      failedCount,
    });

    return {
      eventId: event.eventId,
      tenantId: event.tenantId,
      totalTargets: envelopes.length,
      deliveredCount,
      failedCount,
      skippedCount: skippedEndpoints.length,
      outcomes,
    };
  }

  getDeadLetters(): ReadonlyArray<{ envelope: SignedWebhookEnvelope; reason: string; failedAtMs: number }> {
    return [...this.deadLetters];
  }

  private async deliverWithRetry(
    envelope: SignedWebhookEnvelope,
    maxRetries: number,
  ): Promise<EndpointDeliveryOutcome> {
    let attempts = 0;
    let lastCode: number | undefined;
    let lastError = '';

    while (attempts <= maxRetries) {
      attempts += 1;
      try {
        const res = await this.http.send(envelope);
        lastCode = res.statusCode;
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return {
            deliveryId: envelope.deliveryId,
            endpointId: envelope.endpointId,
            status: 'delivered',
            attempts,
            statusCode: res.statusCode,
          };
        }
        lastError = `HTTP ${res.statusCode}`;
        // Do not retry non-429 4xx client rejections
        if (res.statusCode >= 400 && res.statusCode < 500 && res.statusCode !== 429) {
          break;
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    this.deadLetters.push({
      envelope,
      reason: lastError || 'delivery failed',
      failedAtMs: this.clock(),
    });
    this.onTelemetry?.({
      type: 'webhook.delivery.dead_lettered',
      eventId: envelope.eventId,
      tenantId: JSON.parse(envelope.body).tenantId as string,
      endpointId: envelope.endpointId,
    });

    return {
      deliveryId: envelope.deliveryId,
      endpointId: envelope.endpointId,
      status: 'failed',
      attempts,
      statusCode: lastCode,
      error: lastError,
    };
  }
}
