/**
 * Webhook delivery middleware & fan-out engine (#1717).
 *
 * Delivers tenant-scoped webhook events to all matching subscriber endpoints
 * with bounded concurrency, per-endpoint failure isolation, HMAC-SHA256
 * payload signing, exponential backoff retries, per-endpoint circuit breaking,
 * idempotent replay deduplication, dead-letter capture, and structured
 * observability hooks (logs, metrics, trace propagation).
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export const WEBHOOK_SIGNATURE_HEADER = 'x-webhook-signature';
export const WEBHOOK_DELIVERY_ID_HEADER = 'x-webhook-delivery-id';
export const WEBHOOK_EVENT_ID_HEADER = 'x-webhook-event-id';
export const WEBHOOK_EVENT_TYPE_HEADER = 'x-webhook-event-type';
export const WEBHOOK_TRACE_ID_HEADER = 'x-trace-id';

export const DEFAULT_SIGNATURE_TOLERANCE_SECONDS = 300;
export const MIN_WEBHOOK_SECRET_LENGTH = 16;
export const DEFAULT_MAX_CONCURRENCY = 8;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_TIMEOUT_MS = 5_000;
export const DEFAULT_BASE_BACKOFF_MS = 100;
export const DEFAULT_MAX_BACKOFF_MS = 5_000;
export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 5;
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 60_000;
export const DEFAULT_MAX_REMEMBERED_DELIVERIES = 10_000;
export const DEFAULT_MAX_DEAD_LETTERS = 1_000;
export const DEFAULT_MAX_PAYLOAD_BYTES = 64 * 1024;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9_.-]{0,127}$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;

export interface WebhookEndpoint {
  id: string;
  tenantId: string;
  url: string;
  secret: string;
  events: readonly string[];
  enabled: boolean;
  maxAttempts?: number;
  timeoutMs?: number;
  headers?: Readonly<Record<string, string>>;
}

export interface WebhookEventEnvelope {
  id: string;
  type: string;
  tenantId: string;
  occurredAt: string;
  payload: Record<string, unknown>;
  idempotencyKey?: string;
  traceId?: string;
}

export interface WebhookTransportRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export interface WebhookTransportResponse {
  status: number;
  body?: string;
}

export type WebhookTransport = (
  request: WebhookTransportRequest,
) => Promise<WebhookTransportResponse>;

export interface WebhookDeliveryAttempt {
  attempt: number;
  statusCode?: number;
  latencyMs: number;
  ok: boolean;
  error?: string;
  attemptedAt: number;
}

export type EndpointDeliveryStatus =
  | 'delivered'
  | 'failed'
  | 'skipped'
  | 'circuit_open'
  | 'deduplicated';

export interface WebhookEndpointDeliveryResult {
  endpointId: string;
  url: string;
  status: EndpointDeliveryStatus;
  attempts: WebhookDeliveryAttempt[];
  finalStatusCode?: number;
  durationMs: number;
  deadLetterId?: string;
  error?: string;
}

export type FanOutStatus = 'completed' | 'partial_failure' | 'failed' | 'no_targets';

export interface WebhookFanOutResult {
  deliveryId: string;
  eventId: string;
  eventType: string;
  tenantId: string;
  traceId: string;
  totalTargets: number;
  delivered: number;
  failed: number;
  skipped: number;
  circuitOpen: number;
  deduplicated: number;
  status: FanOutStatus;
  results: WebhookEndpointDeliveryResult[];
  startedAt: number;
  completedAt: number;
  durationMs: number;
}

export interface DeadLetterRecord {
  id: string;
  deliveryId: string;
  endpointId: string;
  url: string;
  event: WebhookEventEnvelope;
  attempts: WebhookDeliveryAttempt[];
  error: string;
  createdAt: number;
}

export interface WebhookDeliveryMetrics {
  eventsReceived: number;
  fanOutsCompleted: number;
  fanOutsPartialFailure: number;
  fanOutsFailed: number;
  fanOutsNoTargets: number;
  deliveriesSucceeded: number;
  deliveriesFailed: number;
  deliveriesDeduplicated: number;
  deliveriesCircuitOpen: number;
  deliveriesSkipped: number;
  retriesScheduled: number;
  deadLettered: number;
  totalLatencyMs: number;
}

export interface WebhookDeliveryEngineOptions {
  transport?: WebhookTransport;
  maxConcurrency?: number;
  defaultMaxAttempts?: number;
  defaultTimeoutMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
  maxRememberedDeliveries?: number;
  maxDeadLetters?: number;
  maxPayloadBytes?: number;
  allowLocalhost?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  idGenerator?: () => string;
  log?: (line: string) => void;
}

export type SignatureVerificationResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' | 'unconfigured' };

export type UrlValidationResult =
  | { ok: true; normalizedUrl: string }
  | { ok: false; reason: string };

/**
 * Signs a raw webhook payload using HMAC-SHA256 with a timestamp prefix
 * (`t=<unixSeconds>,v1=<hexDigest>`).
 */
export function signWebhookDeliveryPayload(
  secret: string,
  rawBody: string,
  timestampSeconds: number,
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampSeconds}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSeconds},v1=${digest}`;
}

/**
 * Verifies a `t=...,v1=...` webhook signature header against one or more secrets
 * (supporting zero-downtime secret rotation) using constant-time comparison.
 */
export function verifyWebhookDeliverySignature(
  header: string | undefined,
  rawBody: string | undefined,
  secrets: readonly string[],
  nowSeconds: number,
  toleranceSeconds = DEFAULT_SIGNATURE_TOLERANCE_SECONDS,
): SignatureVerificationResult {
  if (secrets.length === 0) {
    return { ok: false, reason: 'unconfigured' };
  }
  if (!header || rawBody === undefined) {
    return { ok: false, reason: 'missing' };
  }
  if (header.length > 1024) {
    return { ok: false, reason: 'malformed' };
  }

  let timestamp: number | undefined;
  const candidateDigests: Buffer[] = [];

  for (const part of header.split(',')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) {
      return { ok: false, reason: 'malformed' };
    }
    const key = part.slice(0, eqIdx).trim();
    const value = part.slice(eqIdx + 1).trim();

    if (key === 't') {
      if (!/^\d{1,12}$/.test(value)) {
        return { ok: false, reason: 'malformed' };
      }
      timestamp = Number(value);
    } else if (key === 'v1') {
      if (!HEX64_PATTERN.test(value)) {
        return { ok: false, reason: 'malformed' };
      }
      candidateDigests.push(Buffer.from(value, 'hex'));
    }
  }

  if (timestamp === undefined || candidateDigests.length === 0) {
    return { ok: false, reason: 'malformed' };
  }

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, reason: 'stale' };
  }

  for (const secret of secrets) {
    const expectedHex = createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    for (const candidate of candidateDigests) {
      if (
        candidate.length === expectedBuf.length &&
        timingSafeEqual(candidate, expectedBuf)
      ) {
        return { ok: true, timestamp };
      }
    }
  }

  return { ok: false, reason: 'mismatch' };
}

/**
 * Validates that a subscriber webhook URL is safe to deliver to (HTTPS required,
 * no embedded credentials, blocks cloud metadata / link-local addresses).
 */
export function validateWebhookEndpointUrl(
  rawUrl: string,
  allowLocalhost = false,
): UrlValidationResult {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { ok: false, reason: 'URL is required' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'Malformed URL' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URL must not contain embedded credentials' };
  }

  const host = parsed.hostname.toLowerCase();
  const isLocalhost =
    host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';

  if (parsed.protocol === 'http:') {
    if (!allowLocalhost || !isLocalhost) {
      return { ok: false, reason: 'HTTPS is required for webhook endpoints' };
    }
  } else if (parsed.protocol !== 'https:') {
    return { ok: false, reason: `Unsupported protocol: ${parsed.protocol}` };
  }

  // Block link-local / cloud metadata endpoints (e.g. 169.254.169.254)
  if (
    host === '169.254.169.254' ||
    host.startsWith('169.254.') ||
    host === 'metadata.google.internal' ||
    host === '0.0.0.0'
  ) {
    return { ok: false, reason: 'Blocked private/metadata host' };
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}

/**
 * Matches a concrete event type (e.g. `payment.settled`) against a subscription
 * pattern (`*`, exact match, or prefix wildcard like `payment.*`).
 */
export function matchesWebhookEventPattern(
  eventType: string,
  patterns: readonly string[],
): boolean {
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    if (pattern === '*') return true;
    if (pattern === eventType) return true;
    if (pattern.endsWith('.*')) {
      const prefix = pattern.slice(0, -1); // includes trailing '.'
      if (eventType.startsWith(prefix)) return true;
    }
  }
  return false;
}

/**
 * Determines whether a failed HTTP status code is transient and eligible for retry.
 */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Validates an outbound webhook event envelope before fan-out.
 */
export function validateWebhookEventEnvelope(
  event: WebhookEventEnvelope,
  maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
): { ok: true; serializedBody: string } | { ok: false; error: string } {
  if (!event || typeof event !== 'object') {
    return { ok: false, error: 'Event envelope must be an object' };
  }
  if (!event.id || !ID_PATTERN.test(event.id)) {
    return { ok: false, error: 'Invalid event id' };
  }
  if (!event.type || !EVENT_TYPE_PATTERN.test(event.type)) {
    return { ok: false, error: 'Invalid event type' };
  }
  if (!event.tenantId || !ID_PATTERN.test(event.tenantId)) {
    return { ok: false, error: 'Invalid tenantId' };
  }
  if (!event.occurredAt || Number.isNaN(Date.parse(event.occurredAt))) {
    return { ok: false, error: 'Invalid occurredAt timestamp' };
  }
  if (!event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
    return { ok: false, error: 'Event payload must be a JSON object' };
  }

  const serializedBody = JSON.stringify({
    id: event.id,
    type: event.type,
    tenantId: event.tenantId,
    occurredAt: event.occurredAt,
    payload: event.payload,
  });

  if (Buffer.byteLength(serializedBody, 'utf8') > maxPayloadBytes) {
    return { ok: false, error: `Serialized event exceeds max size of ${maxPayloadBytes} bytes` };
  }

  return { ok: true, serializedBody };
}

interface CircuitState {
  consecutiveFailures: number;
  openedAt: number | null;
}

async function defaultFetchTransport(
  request: WebhookTransportRequest,
): Promise<WebhookTransportResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  try {
    const res = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: controller.signal,
    });
    const body = await res.text().catch(() => undefined);
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Core webhook delivery & fan-out engine with bounded concurrency,
 * retries, circuit breaker, deduplication, dead-letter queue, and metrics.
 */
export class WebhookDeliveryFanOutEngine {
  private readonly transport: WebhookTransport;
  private readonly maxConcurrency: number;
  private readonly defaultMaxAttempts: number;
  private readonly defaultTimeoutMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly circuitFailureThreshold: number;
  private readonly circuitCooldownMs: number;
  private readonly maxRememberedDeliveries: number;
  private readonly maxDeadLetters: number;
  private readonly maxPayloadBytes: number;
  private readonly allowLocalhost: boolean;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly idGenerator: () => string;
  private readonly log?: (line: string) => void;

  private readonly circuits = new Map<string, CircuitState>();
  private readonly deliveredKeys = new Set<string>();
  private readonly deadLetters: DeadLetterRecord[] = [];
  private readonly metrics: WebhookDeliveryMetrics = {
    eventsReceived: 0,
    fanOutsCompleted: 0,
    fanOutsPartialFailure: 0,
    fanOutsFailed: 0,
    fanOutsNoTargets: 0,
    deliveriesSucceeded: 0,
    deliveriesFailed: 0,
    deliveriesDeduplicated: 0,
    deliveriesCircuitOpen: 0,
    deliveriesSkipped: 0,
    retriesScheduled: 0,
    deadLettered: 0,
    totalLatencyMs: 0,
  };

  constructor(options: WebhookDeliveryEngineOptions = {}) {
    this.transport = options.transport ?? defaultFetchTransport;
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
    this.defaultMaxAttempts = Math.max(1, options.defaultMaxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.defaultTimeoutMs = Math.max(50, options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.baseBackoffMs = Math.max(0, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.circuitFailureThreshold = Math.max(
      1,
      options.circuitFailureThreshold ?? DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
    );
    this.circuitCooldownMs = Math.max(0, options.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS);
    this.maxRememberedDeliveries = Math.max(
      1,
      options.maxRememberedDeliveries ?? DEFAULT_MAX_REMEMBERED_DELIVERIES,
    );
    this.maxDeadLetters = Math.max(1, options.maxDeadLetters ?? DEFAULT_MAX_DEAD_LETTERS);
    this.maxPayloadBytes = Math.max(256, options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES);
    this.allowLocalhost = options.allowLocalhost ?? false;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.idGenerator = options.idGenerator ?? (() => randomUUID());
    this.log = options.log;
  }

  private emitLog(event: string, fields: Record<string, unknown>): void {
    if (!this.log) return;
    try {
      this.log(
        JSON.stringify({
          service: 'webhook-delivery',
          event,
          timestamp: this.now(),
          ...fields,
        }),
      );
    } catch {
      // Observability logging must never break delivery execution.
    }
  }

  private rememberDeliveryKey(key: string): void {
    if (this.deliveredKeys.size >= this.maxRememberedDeliveries) {
      const oldest = this.deliveredKeys.values().next().value;
      if (oldest !== undefined) {
        this.deliveredKeys.delete(oldest);
      }
    }
    this.deliveredKeys.add(key);
  }

  private isCircuitOpen(endpointId: string, nowMs: number): boolean {
    const state = this.circuits.get(endpointId);
    if (!state || state.openedAt === null) {
      return false;
    }
    if (nowMs - state.openedAt >= this.circuitCooldownMs) {
      // Half-open probe allowed
      return false;
    }
    return true;
  }

  private recordCircuitSuccess(endpointId: string): void {
    this.circuits.delete(endpointId);
  }

  private recordCircuitFailure(endpointId: string, nowMs: number): void {
    const current = this.circuits.get(endpointId) ?? {
      consecutiveFailures: 0,
      openedAt: null,
    };
    current.consecutiveFailures += 1;
    if (current.consecutiveFailures >= this.circuitFailureThreshold) {
      current.openedAt = nowMs;
      this.emitLog('webhook_delivery.circuit_opened', {
        endpointId,
        consecutiveFailures: current.consecutiveFailures,
      });
    }
    this.circuits.set(endpointId, current);
  }

  private pushDeadLetter(record: DeadLetterRecord): void {
    if (this.deadLetters.length >= this.maxDeadLetters) {
      this.deadLetters.shift();
    }
    this.deadLetters.push(record);
    this.metrics.deadLettered += 1;
  }

  /**
   * Fans out a single validated event to all matching enabled endpoints for the
   * event's tenant with bounded concurrency and per-endpoint failure isolation.
   */
  async fanOut(
    event: WebhookEventEnvelope,
    endpoints: readonly WebhookEndpoint[],
  ): Promise<WebhookFanOutResult> {
    const validation = validateWebhookEventEnvelope(event, this.maxPayloadBytes);
    if (!validation.ok) {
      throw new Error(`Invalid webhook event envelope: ${validation.error}`);
    }

    const startedAt = this.now();
    const deliveryId = this.idGenerator();
    const traceId = event.traceId?.trim() || deliveryId;
    this.metrics.eventsReceived += 1;

    const targets = endpoints.filter(
      (ep) =>
        ep.enabled &&
        ep.tenantId === event.tenantId &&
        matchesWebhookEventPattern(event.type, ep.events),
    );

    if (targets.length === 0) {
      const completedAt = this.now();
      this.metrics.fanOutsNoTargets += 1;
      this.emitLog('webhook_delivery.fanout_no_targets', {
        deliveryId,
        eventId: event.id,
        eventType: event.type,
        tenantId: event.tenantId,
        traceId,
      });
      return {
        deliveryId,
        eventId: event.id,
        eventType: event.type,
        tenantId: event.tenantId,
        traceId,
        totalTargets: 0,
        delivered: 0,
        failed: 0,
        skipped: 0,
        circuitOpen: 0,
        deduplicated: 0,
        status: 'no_targets',
        results: [],
        startedAt,
        completedAt,
        durationMs: Math.max(0, completedAt - startedAt),
      };
    }

    const results: WebhookEndpointDeliveryResult[] = new Array(targets.length);
    let cursor = 0;
    const workerCount = Math.min(this.maxConcurrency, targets.length);

    const runWorker = async (): Promise<void> => {
      while (true) {
        const index = cursor;
        cursor += 1;
        if (index >= targets.length) break;
        results[index] = await this.deliverToEndpoint(
          targets[index],
          event,
          validation.serializedBody,
          deliveryId,
          traceId,
        );
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    let delivered = 0;
    let failed = 0;
    let skipped = 0;
    let circuitOpen = 0;
    let deduplicated = 0;

    for (const r of results) {
      if (r.status === 'delivered') delivered += 1;
      else if (r.status === 'failed') failed += 1;
      else if (r.status === 'skipped') skipped += 1;
      else if (r.status === 'circuit_open') circuitOpen += 1;
      else if (r.status === 'deduplicated') deduplicated += 1;
    }

    const badCount = failed + circuitOpen + skipped;
    let status: FanOutStatus;
    if (badCount === 0) {
      status = 'completed';
      this.metrics.fanOutsCompleted += 1;
    } else if (delivered + deduplicated > 0) {
      status = 'partial_failure';
      this.metrics.fanOutsPartialFailure += 1;
    } else {
      status = 'failed';
      this.metrics.fanOutsFailed += 1;
    }

    const completedAt = this.now();
    const durationMs = Math.max(0, completedAt - startedAt);
    this.metrics.totalLatencyMs += durationMs;

    this.emitLog('webhook_delivery.fanout_completed', {
      deliveryId,
      eventId: event.id,
      eventType: event.type,
      tenantId: event.tenantId,
      traceId,
      status,
      totalTargets: targets.length,
      delivered,
      failed,
      skipped,
      circuitOpen,
      deduplicated,
      durationMs,
    });

    return {
      deliveryId,
      eventId: event.id,
      eventType: event.type,
      tenantId: event.tenantId,
      traceId,
      totalTargets: targets.length,
      delivered,
      failed,
      skipped,
      circuitOpen,
      deduplicated,
      status,
      results,
      startedAt,
      completedAt,
      durationMs,
    };
  }

  private async deliverToEndpoint(
    endpoint: WebhookEndpoint,
    event: WebhookEventEnvelope,
    serializedBody: string,
    deliveryId: string,
    traceId: string,
  ): Promise<WebhookEndpointDeliveryResult> {
    const startMs = this.now();
    const dedupKey = `${event.idempotencyKey ?? event.id}:${endpoint.id}`;

    if (this.deliveredKeys.has(dedupKey)) {
      this.metrics.deliveriesDeduplicated += 1;
      return {
        endpointId: endpoint.id,
        url: endpoint.url,
        status: 'deduplicated',
        attempts: [],
        durationMs: 0,
      };
    }

    const urlCheck = validateWebhookEndpointUrl(endpoint.url, this.allowLocalhost);
    if (!urlCheck.ok) {
      this.metrics.deliveriesSkipped += 1;
      this.emitLog('webhook_delivery.endpoint_skipped', {
        deliveryId,
        endpointId: endpoint.id,
        reason: urlCheck.reason,
      });
      return {
        endpointId: endpoint.id,
        url: endpoint.url,
        status: 'skipped',
        attempts: [],
        durationMs: Math.max(0, this.now() - startMs),
        error: urlCheck.reason,
      };
    }

    if (!endpoint.secret || endpoint.secret.length < MIN_WEBHOOK_SECRET_LENGTH) {
      this.metrics.deliveriesSkipped += 1;
      return {
        endpointId: endpoint.id,
        url: endpoint.url,
        status: 'skipped',
        attempts: [],
        durationMs: Math.max(0, this.now() - startMs),
        error: `Endpoint secret must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters`,
      };
    }

    if (this.isCircuitOpen(endpoint.id, startMs)) {
      this.metrics.deliveriesCircuitOpen += 1;
      return {
        endpointId: endpoint.id,
        url: urlCheck.normalizedUrl,
        status: 'circuit_open',
        attempts: [],
        durationMs: Math.max(0, this.now() - startMs),
        error: 'Circuit breaker open for endpoint',
      };
    }

    const maxAttempts = Math.max(1, endpoint.maxAttempts ?? this.defaultMaxAttempts);
    const timeoutMs = Math.max(50, endpoint.timeoutMs ?? this.defaultTimeoutMs);
    const attempts: WebhookDeliveryAttempt[] = [];
    let lastError = 'Unknown delivery failure';
    let finalStatusCode: number | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const attemptStart = this.now();
      const timestampSeconds = Math.floor(attemptStart / 1000);
      const signature = signWebhookDeliveryPayload(
        endpoint.secret,
        serializedBody,
        timestampSeconds,
      );

      const headers: Record<string, string> = {
        ...(endpoint.headers ?? {}),
        'content-type': 'application/json',
        [WEBHOOK_SIGNATURE_HEADER]: signature,
        [WEBHOOK_DELIVERY_ID_HEADER]: deliveryId,
        [WEBHOOK_EVENT_ID_HEADER]: event.id,
        [WEBHOOK_EVENT_TYPE_HEADER]: event.type,
        [WEBHOOK_TRACE_ID_HEADER]: traceId,
      };

      try {
        const res = await this.transport({
          url: urlCheck.normalizedUrl,
          method: 'POST',
          headers,
          body: serializedBody,
          timeoutMs,
        });
        const latencyMs = Math.max(0, this.now() - attemptStart);
        finalStatusCode = res.status;

        if (res.status >= 200 && res.status < 300) {
          attempts.push({
            attempt,
            statusCode: res.status,
            latencyMs,
            ok: true,
            attemptedAt: attemptStart,
          });
          this.recordCircuitSuccess(endpoint.id);
          this.rememberDeliveryKey(dedupKey);
          this.metrics.deliveriesSucceeded += 1;

          return {
            endpointId: endpoint.id,
            url: urlCheck.normalizedUrl,
            status: 'delivered',
            attempts,
            finalStatusCode: res.status,
            durationMs: Math.max(0, this.now() - startMs),
          };
        }

        lastError = `HTTP ${res.status}`;
        attempts.push({
          attempt,
          statusCode: res.status,
          latencyMs,
          ok: false,
          error: lastError,
          attemptedAt: attemptStart,
        });

        if (!isRetryableHttpStatus(res.status)) {
          break;
        }
      } catch (err) {
        const latencyMs = Math.max(0, this.now() - attemptStart);
        lastError = err instanceof Error ? err.message : String(err);
        attempts.push({
          attempt,
          latencyMs,
          ok: false,
          error: lastError,
          attemptedAt: attemptStart,
        });
      }

      if (attempt < maxAttempts) {
        const backoffMs = Math.min(
          this.maxBackoffMs,
          this.baseBackoffMs * 2 ** (attempt - 1),
        );
        this.metrics.retriesScheduled += 1;
        if (backoffMs > 0) {
          await this.sleep(backoffMs);
        }
      }
    }

    const finishedAt = this.now();
    this.recordCircuitFailure(endpoint.id, finishedAt);
    this.metrics.deliveriesFailed += 1;

    const deadLetterId = this.idGenerator();
    this.pushDeadLetter({
      id: deadLetterId,
      deliveryId,
      endpointId: endpoint.id,
      url: urlCheck.normalizedUrl,
      event,
      attempts,
      error: lastError,
      createdAt: finishedAt,
    });

    this.emitLog('webhook_delivery.endpoint_failed', {
      deliveryId,
      endpointId: endpoint.id,
      eventId: event.id,
      traceId,
      attempts: attempts.length,
      finalStatusCode,
      deadLetterId,
      error: lastError,
    });

    return {
      endpointId: endpoint.id,
      url: urlCheck.normalizedUrl,
      status: 'failed',
      attempts,
      finalStatusCode,
      durationMs: Math.max(0, finishedAt - startMs),
      deadLetterId,
      error: lastError,
    };
  }

  getMetrics(): Readonly<WebhookDeliveryMetrics> {
    return { ...this.metrics };
  }

  getDeadLetters(): readonly DeadLetterRecord[] {
    return [...this.deadLetters];
  }

  removeDeadLetter(deadLetterId: string): boolean {
    const idx = this.deadLetters.findIndex((d) => d.id === deadLetterId);
    if (idx === -1) return false;
    this.deadLetters.splice(idx, 1);
    return true;
  }

  resetCircuit(endpointId: string): void {
    this.circuits.delete(endpointId);
  }
}

export interface WebhookDeliveryContext {
  fanOut: (event: WebhookEventEnvelope) => Promise<WebhookFanOutResult>;
  getMetrics: () => Readonly<WebhookDeliveryMetrics>;
  getDeadLetters: () => readonly DeadLetterRecord[];
}

export interface MiddlewareRequestLike {
  headers?: Record<string, string | string[] | undefined>;
  webhookDelivery?: WebhookDeliveryContext;
}

export interface MiddlewareResponseLike {
  setHeader?: (name: string, value: string) => void;
}

export type MiddlewareNext = (err?: unknown) => void;

/**
 * Express-compatible middleware attaching a tenant-aware webhook fan-out
 * dispatcher and observability context to `req.webhookDelivery`.
 */
export function createWebhookDeliveryMiddleware(
  engine: WebhookDeliveryFanOutEngine,
  getEndpoints: (tenantId: string) => readonly WebhookEndpoint[] | Promise<readonly WebhookEndpoint[]>,
): (req: MiddlewareRequestLike, res: MiddlewareResponseLike, next: MiddlewareNext) => void {
  return (req, res, next) => {
    const traceHeader = req.headers?.[WEBHOOK_TRACE_ID_HEADER];
    const requestTraceId = Array.isArray(traceHeader) ? traceHeader[0] : traceHeader;

    req.webhookDelivery = {
      fanOut: async (event: WebhookEventEnvelope) => {
        const endpoints = await getEndpoints(event.tenantId);
        const enrichedEvent: WebhookEventEnvelope =
          event.traceId || !requestTraceId
            ? event
            : { ...event, traceId: requestTraceId };
        const result = await engine.fanOut(enrichedEvent, endpoints);
        res.setHeader?.(WEBHOOK_DELIVERY_ID_HEADER, result.deliveryId);
        return result;
      },
      getMetrics: () => engine.getMetrics(),
      getDeadLetters: () => engine.getDeadLetters(),
    };

    next();
  };
}
