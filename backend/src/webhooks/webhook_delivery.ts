/**
 * Webhook delivery and fan-out engine (#1717).
 *
 * Fans out domain events across tenant-scoped webhook subscriptions with:
 * - SSRF-safe destination URL validation
 * - HMAC-SHA256 payload signing (`t=<unix>,v1=<hex>`) and timing-safe verification
 * - Bounded-concurrency fan-out with per-target isolation (partial-failure safe)
 * - Idempotent delivery deduplication per (eventId, subscriptionId)
 * - Exponential backoff retries with Retry-After support and fast-fail on 4xx
 * - Per-subscription circuit breaker (closed -> open -> half-open)
 * - Bounded dead-letter queue (DLQ) with deterministic replay
 * - Structured logs, counters/latency metrics, and trace span hooks
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export const WEBHOOK_DELIVERY_SIGNATURE_HEADER = 'x-webhook-signature';
export const WEBHOOK_DELIVERY_ID_HEADER = 'x-webhook-delivery-id';
export const WEBHOOK_EVENT_ID_HEADER = 'x-webhook-event-id';
export const WEBHOOK_EVENT_TYPE_HEADER = 'x-webhook-event-type';
export const WEBHOOK_DELIVERY_TOLERANCE_SECONDS = 300;
export const MIN_WEBHOOK_SECRET_LENGTH = 32;
export const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;

const HEX64 = /^[0-9a-f]{64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const EVENT_PATTERN = /^(\*|[a-z][a-z0-9_-]*(\.(\*|[a-z][a-z0-9_-]*))*)$/;

export interface WebhookSubscriptionInput {
  id?: string;
  tenantId: string;
  url: string;
  secret: string;
  events: readonly string[];
  enabled?: boolean;
  maxRetries?: number;
  timeoutMs?: number;
  headers?: Readonly<Record<string, string>>;
  circuitBreakerThreshold?: number;
  circuitBreakerCooldownMs?: number;
}

export interface WebhookSubscription {
  id: string;
  tenantId: string;
  url: string;
  secret: string;
  events: string[];
  enabled: boolean;
  maxRetries: number;
  timeoutMs: number;
  headers: Record<string, string>;
  circuitBreakerThreshold: number;
  circuitBreakerCooldownMs: number;
  createdAt: number;
}

export interface PublicWebhookSubscription extends Omit<WebhookSubscription, 'secret'> {
  secretPreview: string;
  circuitState: CircuitState;
  consecutiveFailures: number;
}

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface WebhookEvent {
  id: string;
  type: string;
  tenantId: string;
  payload: Record<string, unknown>;
  occurredAt?: number;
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
  headers?: Record<string, string | undefined>;
  body?: string;
}

export type WebhookTransport = (req: WebhookTransportRequest) => Promise<WebhookTransportResponse>;

export interface DeliveryAttemptRecord {
  attempt: number;
  status?: number;
  latencyMs: number;
  error?: string;
  timestamp: number;
}

export type DeliveryOutcomeStatus = 'delivered' | 'failed' | 'skipped_circuit_open' | 'deduplicated';

export interface SubscriptionDeliveryResult {
  deliveryId: string;
  eventId: string;
  eventType: string;
  subscriptionId: string;
  url: string;
  status: DeliveryOutcomeStatus;
  httpStatus?: number;
  attempts: number;
  totalLatencyMs: number;
  deduplicated?: boolean;
  error?: string;
  attemptHistory: DeliveryAttemptRecord[];
}

export interface FanoutDispatchReport {
  eventId: string;
  eventType: string;
  tenantId: string;
  traceId: string;
  matchedSubscriptions: number;
  succeeded: number;
  failed: number;
  skipped: number;
  deduplicated: number;
  durationMs: number;
  results: SubscriptionDeliveryResult[];
}

export interface DeadLetterEntry {
  deliveryId: string;
  event: WebhookEvent;
  subscriptionId: string;
  url: string;
  attempts: number;
  lastHttpStatus?: number;
  lastError?: string;
  failedAt: number;
}

export interface WebhookDeliverySpan {
  name: string;
  traceId: string;
  status: 'ok' | 'error';
  durationMs: number;
  attributes: Record<string, string | number | boolean>;
}

export interface WebhookDeliveryMetrics {
  eventsDispatched: number;
  fanoutTargets: number;
  deliveriesSucceeded: number;
  deliveriesFailed: number;
  deliveriesRetried: number;
  deliveriesDeduplicated: number;
  circuitOpenSkips: number;
  deadLettered: number;
  deadLetterReplayed: number;
  totalLatencyMs: number;
}

export interface WebhookDeliveryEngineOptions {
  transport?: WebhookTransport;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  onSpan?: (span: WebhookDeliverySpan) => void;
  maxConcurrency?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxDeadLetters?: number;
  maxDeduplicationEntries?: number;
  allowUnsafeUrls?: boolean;
}

export type WebhookSignatureVerificationResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' | 'unconfigured' };

interface CircuitTracker {
  state: CircuitState;
  consecutiveFailures: number;
  openedAt?: number;
}

const PRIVATE_IPV4_PATTERNS = [
  /^0\./,
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === '::1' ||
    host === '::' ||
    host === '0.0.0.0' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  if (PRIVATE_IPV4_PATTERNS.some((re) => re.test(host))) return true;
  if (/^(fc|fd)[0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true;
  if (/^::ffff:(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(host)) return true;
  return false;
}

export function validateWebhookUrl(rawUrl: string, allowUnsafeUrls = false): { ok: true; normalized: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'invalid_url' };
  }
  if (parsed.protocol !== 'https:' && !(allowUnsafeUrls && parsed.protocol === 'http:')) {
    return { ok: false, error: 'insecure_protocol' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'credentials_not_allowed' };
  }
  if (!allowUnsafeUrls && isPrivateOrLoopbackHost(parsed.hostname)) {
    return { ok: false, error: 'disallowed_private_host' };
  }
  return { ok: true, normalized: parsed.toString() };
}

export function matchesWebhookEvent(pattern: string, eventType: string): boolean {
  if (pattern === '*') return true;
  if (pattern === eventType) return true;
  const pParts = pattern.split('.');
  const eParts = eventType.split('.');
  for (let i = 0; i < pParts.length; i += 1) {
    const seg = pParts[i];
    if (seg === '*') {
      if (i === pParts.length - 1) return eParts.length >= pParts.length;
      if (i >= eParts.length) return false;
      continue;
    }
    if (eParts[i] !== seg) return false;
  }
  return pParts.length === eParts.length;
}

export function signWebhookDeliveryPayload(secret: string, rawBody: string, timestampSeconds: number): string {
  const mac = createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`).digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export function verifyWebhookDeliverySignature(
  header: string | undefined,
  rawBody: string | undefined,
  secrets: readonly string[],
  nowSeconds: number,
  toleranceSeconds = WEBHOOK_DELIVERY_TOLERANCE_SECONDS,
): WebhookSignatureVerificationResult {
  if (secrets.length === 0) return { ok: false, reason: 'unconfigured' };
  if (!header || rawBody === undefined) return { ok: false, reason: 'missing' };
  if (header.length > 1024) return { ok: false, reason: 'malformed' };

  let timestamp: number | undefined;
  const candidates: Buffer[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.trim().split('=', 2);
    if (key === 't' && /^\d{1,12}$/.test(value ?? '')) timestamp = Number(value);
    else if (key === 'v1' && HEX64.test(value ?? '')) candidates.push(Buffer.from(value, 'hex'));
  }

  if (timestamp === undefined || candidates.length === 0 || candidates.length > 4) {
    return { ok: false, reason: 'malformed' };
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, reason: 'stale' };
  }

  for (const secret of secrets) {
    const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
    if (candidates.some((candidate) => timingSafeEqual(candidate, expected))) {
      return { ok: true, timestamp };
    }
  }
  return { ok: false, reason: 'mismatch' };
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function parseRetryAfterMs(headers: Record<string, string | undefined> | undefined, maxBackoffMs: number): number | undefined {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === 'retry-after');
  if (!key) return undefined;
  const raw = headers[key]?.trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) {
    return Math.min(Number(raw) * 1000, maxBackoffMs);
  }
  return undefined;
}

async function defaultFetchTransport(req: WebhookTransportRequest): Promise<WebhookTransportResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), req.timeoutMs);
  try {
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal: controller.signal,
    });
    const outHeaders: Record<string, string | undefined> = {};
    res.headers.forEach((value, key) => {
      outHeaders[key.toLowerCase()] = value;
    });
    const text = await res.text().catch(() => '');
    return { status: res.status, headers: outHeaders, body: text };
  } finally {
    clearTimeout(timer);
  }
}

export class WebhookDeliveryEngine {
  readonly metrics: WebhookDeliveryMetrics = {
    eventsDispatched: 0,
    fanoutTargets: 0,
    deliveriesSucceeded: 0,
    deliveriesFailed: 0,
    deliveriesRetried: 0,
    deliveriesDeduplicated: 0,
    circuitOpenSkips: 0,
    deadLettered: 0,
    deadLetterReplayed: 0,
    totalLatencyMs: 0,
  };

  private readonly transport: WebhookTransport;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly onSpan?: (span: WebhookDeliverySpan) => void;
  private readonly maxConcurrency: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxDeadLetters: number;
  private readonly maxDeduplicationEntries: number;
  private readonly allowUnsafeUrls: boolean;

  private readonly subscriptions = new Map<string, WebhookSubscription>();
  private readonly circuits = new Map<string, CircuitTracker>();
  private readonly dedupeCache = new Map<string, SubscriptionDeliveryResult>();
  private readonly deadLetters = new Map<string, DeadLetterEntry>();

  constructor(options: WebhookDeliveryEngineOptions = {}) {
    this.transport = options.transport ?? defaultFetchTransport;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.log = options.log ?? ((line) => console.info(line));
    this.onSpan = options.onSpan;
    this.maxConcurrency = Math.max(1, Math.min(options.maxConcurrency ?? 8, 64));
    this.baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 200);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 10_000);
    this.maxDeadLetters = Math.max(1, options.maxDeadLetters ?? 5_000);
    this.maxDeduplicationEntries = Math.max(1, options.maxDeduplicationEntries ?? 50_000);
    this.allowUnsafeUrls = options.allowUnsafeUrls ?? false;
  }

  registerSubscription(input: WebhookSubscriptionInput): PublicWebhookSubscription {
    if (!SAFE_ID.test(input.tenantId)) {
      throw new Error('invalid_tenant_id');
    }
    const id = input.id ?? `whsub_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    if (!SAFE_ID.test(id)) {
      throw new Error('invalid_subscription_id');
    }
    const urlCheck = validateWebhookUrl(input.url, this.allowUnsafeUrls);
    if (!urlCheck.ok) {
      throw new Error(urlCheck.error);
    }
    if (typeof input.secret !== 'string' || input.secret.length < MIN_WEBHOOK_SECRET_LENGTH) {
      throw new Error('secret_too_short');
    }
    if (!Array.isArray(input.events) || input.events.length === 0) {
      throw new Error('events_required');
    }
    const normalizedEvents: string[] = [];
    for (const ev of input.events) {
      if (typeof ev !== 'string' || !EVENT_PATTERN.test(ev)) {
        throw new Error(`invalid_event_pattern:${String(ev)}`);
      }
      if (!normalizedEvents.includes(ev)) normalizedEvents.push(ev);
    }

    const subscription: WebhookSubscription = {
      id,
      tenantId: input.tenantId,
      url: urlCheck.normalized,
      secret: input.secret,
      events: normalizedEvents,
      enabled: input.enabled ?? true,
      maxRetries: Math.max(0, Math.min(input.maxRetries ?? 3, 10)),
      timeoutMs: Math.max(50, Math.min(input.timeoutMs ?? 5_000, 30_000)),
      headers: { ...(input.headers ?? {}) },
      circuitBreakerThreshold: Math.max(1, Math.min(input.circuitBreakerThreshold ?? 5, 50)),
      circuitBreakerCooldownMs: Math.max(100, Math.min(input.circuitBreakerCooldownMs ?? 60_000, 3_600_000)),
      createdAt: this.now(),
    };

    this.subscriptions.set(id, subscription);
    if (!this.circuits.has(id)) {
      this.circuits.set(id, { state: 'closed', consecutiveFailures: 0 });
    }
    this.emitLog('webhook_subscription_registered', {
      subscriptionId: id,
      tenantId: subscription.tenantId,
      url: subscription.url,
      events: subscription.events,
    });
    return this.toPublicSubscription(subscription);
  }

  removeSubscription(subscriptionId: string): boolean {
    const removed = this.subscriptions.delete(subscriptionId);
    this.circuits.delete(subscriptionId);
    return removed;
  }

  setSubscriptionEnabled(subscriptionId: string, enabled: boolean): PublicWebhookSubscription | undefined {
    const sub = this.subscriptions.get(subscriptionId);
    if (!sub) return undefined;
    sub.enabled = enabled;
    return this.toPublicSubscription(sub);
  }

  listSubscriptions(tenantId?: string): PublicWebhookSubscription[] {
    const out: PublicWebhookSubscription[] = [];
    for (const sub of this.subscriptions.values()) {
      if (tenantId && sub.tenantId !== tenantId) continue;
      out.push(this.toPublicSubscription(sub));
    }
    return out;
  }

  getDeadLetters(tenantId?: string): DeadLetterEntry[] {
    const out: DeadLetterEntry[] = [];
    for (const entry of this.deadLetters.values()) {
      if (tenantId && entry.event.tenantId !== tenantId) continue;
      out.push({ ...entry, event: { ...entry.event } });
    }
    return out;
  }

  getMetrics(): WebhookDeliveryMetrics {
    return { ...this.metrics };
  }

  async dispatch(event: WebhookEvent): Promise<FanoutDispatchReport> {
    if (!SAFE_ID.test(event.id)) throw new Error('invalid_event_id');
    if (!SAFE_ID.test(event.tenantId)) throw new Error('invalid_tenant_id');
    if (!EVENT_PATTERN.test(event.type) || event.type.includes('*')) {
      throw new Error('invalid_event_type');
    }

    const startedAt = this.now();
    const traceId = event.traceId ?? `tr_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const normalizedEvent: WebhookEvent = {
      ...event,
      occurredAt: event.occurredAt ?? startedAt,
      traceId,
    };

    const rawBody = JSON.stringify({
      id: normalizedEvent.id,
      type: normalizedEvent.type,
      tenantId: normalizedEvent.tenantId,
      occurredAt: normalizedEvent.occurredAt,
      data: normalizedEvent.payload,
    });
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_WEBHOOK_BODY_BYTES) {
      throw new Error('payload_too_large');
    }

    const matched: WebhookSubscription[] = [];
    for (const sub of this.subscriptions.values()) {
      if (!sub.enabled) continue;
      if (sub.tenantId !== normalizedEvent.tenantId) continue;
      if (sub.events.some((pattern) => matchesWebhookEvent(pattern, normalizedEvent.type))) {
        matched.push(sub);
      }
    }

    this.metrics.eventsDispatched += 1;
    this.metrics.fanoutTargets += matched.length;

    const results = await this.runBounded(matched, this.maxConcurrency, (sub) =>
      this.deliverToSubscription(normalizedEvent, rawBody, sub, false),
    );

    const succeeded = results.filter((r) => r.status === 'delivered').length;
    const failed = results.filter((r) => r.status === 'failed').length;
    const skipped = results.filter((r) => r.status === 'skipped_circuit_open').length;
    const deduplicated = results.filter((r) => r.status === 'deduplicated').length;
    const durationMs = Math.max(0, this.now() - startedAt);

    this.emitSpan({
      name: 'webhook_delivery.fanout',
      traceId,
      status: failed > 0 ? 'error' : 'ok',
      durationMs,
      attributes: {
        eventId: normalizedEvent.id,
        eventType: normalizedEvent.type,
        tenantId: normalizedEvent.tenantId,
        matchedSubscriptions: matched.length,
        succeeded,
        failed,
        skipped,
        deduplicated,
      },
    });

    this.emitLog('webhook_fanout_completed', {
      traceId,
      eventId: normalizedEvent.id,
      eventType: normalizedEvent.type,
      tenantId: normalizedEvent.tenantId,
      matched: matched.length,
      succeeded,
      failed,
      skipped,
      deduplicated,
      durationMs,
    });

    return {
      eventId: normalizedEvent.id,
      eventType: normalizedEvent.type,
      tenantId: normalizedEvent.tenantId,
      traceId,
      matchedSubscriptions: matched.length,
      succeeded,
      failed,
      skipped,
      deduplicated,
      durationMs,
      results,
    };
  }

  async replayDeadLetter(deliveryId: string): Promise<SubscriptionDeliveryResult | undefined> {
    const entry = this.deadLetters.get(deliveryId);
    if (!entry) return undefined;
    const sub = this.subscriptions.get(entry.subscriptionId);
    if (!sub) return undefined;

    const rawBody = JSON.stringify({
      id: entry.event.id,
      type: entry.event.type,
      tenantId: entry.event.tenantId,
      occurredAt: entry.event.occurredAt ?? this.now(),
      data: entry.event.payload,
    });

    this.metrics.deadLetterReplayed += 1;
    const result = await this.deliverToSubscription(entry.event, rawBody, sub, true);
    if (result.status === 'delivered') {
      this.deadLetters.delete(deliveryId);
    }
    return result;
  }

  private async deliverToSubscription(
    event: WebhookEvent,
    rawBody: string,
    sub: WebhookSubscription,
    bypassDedupe: boolean,
  ): Promise<SubscriptionDeliveryResult> {
    const dedupeKey = `${event.id}:${sub.id}`;
    if (!bypassDedupe) {
      const prior = this.dedupeCache.get(dedupeKey);
      if (prior && prior.status === 'delivered') {
        this.metrics.deliveriesDeduplicated += 1;
        return {
          ...prior,
          status: 'deduplicated',
          deduplicated: true,
        };
      }
    }

    const deliveryId = `dlv_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const circuit = this.circuits.get(sub.id) ?? { state: 'closed', consecutiveFailures: 0 };
    this.circuits.set(sub.id, circuit);

    if (circuit.state === 'open') {
      const elapsed = this.now() - (circuit.openedAt ?? 0);
      if (elapsed < sub.circuitBreakerCooldownMs) {
        this.metrics.circuitOpenSkips += 1;
        this.emitLog('webhook_delivery_circuit_open', {
          traceId: event.traceId,
          deliveryId,
          eventId: event.id,
          subscriptionId: sub.id,
        });
        return {
          deliveryId,
          eventId: event.id,
          eventType: event.type,
          subscriptionId: sub.id,
          url: sub.url,
          status: 'skipped_circuit_open',
          attempts: 0,
          totalLatencyMs: 0,
          error: 'circuit_open',
          attemptHistory: [],
        };
      }
      circuit.state = 'half_open';
    }

    const maxAttempts = sub.maxRetries + 1;
    const attemptHistory: DeliveryAttemptRecord[] = [];
    let totalLatencyMs = 0;
    let lastHttpStatus: number | undefined;
    let lastError: string | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const attemptStart = this.now();
      const timestampSeconds = Math.floor(attemptStart / 1000);
      const signature = signWebhookDeliveryPayload(sub.secret, rawBody, timestampSeconds);

      const headers: Record<string, string> = {
        ...sub.headers,
        'content-type': 'application/json',
        [WEBHOOK_DELIVERY_SIGNATURE_HEADER]: signature,
        [WEBHOOK_DELIVERY_ID_HEADER]: deliveryId,
        [WEBHOOK_EVENT_ID_HEADER]: event.id,
        [WEBHOOK_EVENT_TYPE_HEADER]: event.type,
      };
      if (event.traceId) {
        headers['x-trace-id'] = event.traceId;
      }

      try {
        const res = await this.transport({
          url: sub.url,
          method: 'POST',
          headers,
          body: rawBody,
          timeoutMs: sub.timeoutMs,
        });
        const latencyMs = Math.max(0, this.now() - attemptStart);
        totalLatencyMs += latencyMs;
        lastHttpStatus = res.status;

        if (res.status >= 200 && res.status < 300) {
          attemptHistory.push({ attempt, status: res.status, latencyMs, timestamp: attemptStart });
          circuit.state = 'closed';
          circuit.consecutiveFailures = 0;
          circuit.openedAt = undefined;

          this.metrics.deliveriesSucceeded += 1;
          this.metrics.totalLatencyMs += totalLatencyMs;

          const result: SubscriptionDeliveryResult = {
            deliveryId,
            eventId: event.id,
            eventType: event.type,
            subscriptionId: sub.id,
            url: sub.url,
            status: 'delivered',
            httpStatus: res.status,
            attempts: attempt,
            totalLatencyMs,
            attemptHistory,
          };
          this.rememberDedupe(dedupeKey, result);
          this.emitSpan({
            name: 'webhook_delivery.attempt',
            traceId: event.traceId ?? deliveryId,
            status: 'ok',
            durationMs: totalLatencyMs,
            attributes: {
              deliveryId,
              subscriptionId: sub.id,
              attempts: attempt,
              httpStatus: res.status,
            },
          });
          return result;
        }

        lastError = `http_${res.status}`;
        attemptHistory.push({ attempt, status: res.status, latencyMs, error: lastError, timestamp: attemptStart });

        if (!isRetryableStatus(res.status) || attempt === maxAttempts) {
          break;
        }

        this.metrics.deliveriesRetried += 1;
        const retryAfterMs = parseRetryAfterMs(res.headers, this.maxBackoffMs);
        const backoffMs = retryAfterMs ?? Math.min(this.baseBackoffMs * 2 ** (attempt - 1), this.maxBackoffMs);
        if (backoffMs > 0) await this.sleep(backoffMs);
      } catch (err) {
        const latencyMs = Math.max(0, this.now() - attemptStart);
        totalLatencyMs += latencyMs;
        lastError = err instanceof Error ? err.message : 'transport_error';
        attemptHistory.push({ attempt, latencyMs, error: lastError, timestamp: attemptStart });

        if (attempt === maxAttempts) {
          break;
        }
        this.metrics.deliveriesRetried += 1;
        const backoffMs = Math.min(this.baseBackoffMs * 2 ** (attempt - 1), this.maxBackoffMs);
        if (backoffMs > 0) await this.sleep(backoffMs);
      }
    }

    circuit.consecutiveFailures += 1;
    if (circuit.consecutiveFailures >= sub.circuitBreakerThreshold || circuit.state === 'half_open') {
      circuit.state = 'open';
      circuit.openedAt = this.now();
    }

    this.metrics.deliveriesFailed += 1;
    this.metrics.totalLatencyMs += totalLatencyMs;
    this.recordDeadLetter({
      deliveryId,
      event,
      subscriptionId: sub.id,
      url: sub.url,
      attempts: attemptHistory.length,
      lastHttpStatus,
      lastError,
      failedAt: this.now(),
    });

    this.emitSpan({
      name: 'webhook_delivery.attempt',
      traceId: event.traceId ?? deliveryId,
      status: 'error',
      durationMs: totalLatencyMs,
      attributes: {
        deliveryId,
        subscriptionId: sub.id,
        attempts: attemptHistory.length,
        httpStatus: lastHttpStatus ?? 0,
        error: lastError ?? 'unknown',
      },
    });

    return {
      deliveryId,
      eventId: event.id,
      eventType: event.type,
      subscriptionId: sub.id,
      url: sub.url,
      status: 'failed',
      httpStatus: lastHttpStatus,
      attempts: attemptHistory.length,
      totalLatencyMs,
      error: lastError,
      attemptHistory,
    };
  }

  private rememberDedupe(key: string, result: SubscriptionDeliveryResult): void {
    if (this.dedupeCache.size >= this.maxDeduplicationEntries) {
      const oldest = this.dedupeCache.keys().next().value;
      if (oldest) this.dedupeCache.delete(oldest);
    }
    this.dedupeCache.set(key, result);
  }

  private recordDeadLetter(entry: DeadLetterEntry): void {
    if (this.deadLetters.size >= this.maxDeadLetters) {
      const oldest = this.deadLetters.keys().next().value;
      if (oldest) this.deadLetters.delete(oldest);
    }
    this.deadLetters.set(entry.deliveryId, entry);
    this.metrics.deadLettered += 1;
  }

  private toPublicSubscription(sub: WebhookSubscription): PublicWebhookSubscription {
    const circuit = this.circuits.get(sub.id) ?? { state: 'closed', consecutiveFailures: 0 };
    const { secret, ...rest } = sub;
    return {
      ...rest,
      events: [...sub.events],
      headers: { ...sub.headers },
      secretPreview: `${secret.slice(0, 4)}***${secret.slice(-4)}`,
      circuitState: circuit.state,
      consecutiveFailures: circuit.consecutiveFailures,
    };
  }

  private async runBounded<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let cursor = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await worker(items[index]);
      }
    });
    await Promise.all(runners);
    return results;
  }

  private emitLog(event: string, fields: Record<string, unknown>): void {
    this.log(JSON.stringify({ ts: new Date(this.now()).toISOString(), component: 'webhook_delivery', event, ...fields }));
  }

  private emitSpan(span: WebhookDeliverySpan): void {
    if (this.onSpan) this.onSpan(span);
  }
}
