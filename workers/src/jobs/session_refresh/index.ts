/**
 * Session refresh worker job with isolated HMAC-signed webhook fan-out (#1754).
 *
 * Evaluates due session refreshes (and replay-revocation events), persists
 * rotated session generations, and fans out HMAC-SHA256 signed webhooks to all
 * active org subscribers with per-subscriber isolation, deterministic
 * exponential backoff retries, idempotent delivery tracking, dead-letter
 * capture, and structured JSON observability. Uses only Node built-ins.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  DEFAULT_SESSION_REFRESH_POLICY,
  buildSessionRefreshWebhookEnvelope,
  evaluateSessionRefreshWindow,
  validateSubscriber,
  type SessionRecord,
  type SessionRefreshPolicy,
  type SessionRefreshWebhookEnvelope,
  type SessionWebhookSubscriber,
} from '../../../../packages/payment-types/session_refresh.js';

export const SESSION_WEBHOOK_SIGNATURE_HEADER =
  'x-agenticpay-session-signature';

export interface WebhookDeliveryRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
  attempt: number;
}

export interface WebhookDeliveryResponse {
  status: number;
  error?: string;
}

export type WebhookTransport = (
  req: WebhookDeliveryRequest,
) => Promise<WebhookDeliveryResponse>;

export interface FanoutDeliveryRecord {
  deliveryKey: string;
  eventId: string;
  subscriberId: string;
  endpointUrl: string;
  status: 'delivered' | 'retrying' | 'dead_lettered';
  attempts: number;
  lastStatus: number | null;
  lastError: string | null;
  nextAttemptAtMs: number | null;
}

export interface FanoutRunReport {
  event: SessionRefreshWebhookEnvelope | null;
  session: SessionRecord;
  delivered: number;
  retrying: number;
  deadLettered: number;
  skippedDuplicate: number;
  deliveries: FanoutDeliveryRecord[];
}

export interface SessionRefreshJobOptions {
  transport: WebhookTransport;
  policy?: SessionRefreshPolicy;
  maxAttempts?: number;
  baseBackoffMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export function signSessionWebhookBody(
  secret: string,
  body: string,
  timestampSeconds: number,
): string {
  const mac = createHmac('sha256', secret)
    .update(`${timestampSeconds}.${body}`, 'utf8')
    .digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export function verifySessionWebhookBody(
  secret: string,
  body: string,
  header: string | undefined,
): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(
    header
      .split(',')
      .map((kv) => kv.trim().split('='))
      .filter((pair): pair is [string, string] => pair.length === 2),
  );
  const ts = Number.parseInt(parts.t ?? '', 10);
  const sig = parts.v1 ?? '';
  if (!Number.isInteger(ts) || !/^[0-9a-f]{64}$/i.test(sig)) return false;
  const expected = createHmac('sha256', secret)
    .update(`${ts}.${body}`, 'utf8')
    .digest('hex');
  const a = Buffer.from(sig.toLowerCase(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

interface PendingRetry {
  subscriber: SessionWebhookSubscriber;
  envelope: SessionRefreshWebhookEnvelope;
  record: FanoutDeliveryRecord;
}

export class SessionRefreshFanoutJob {
  private readonly transport: WebhookTransport;
  private readonly policy: SessionRefreshPolicy;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly subscribers = new Map<string, SessionWebhookSubscriber>();
  private readonly deliveredKeys = new Set<string>();
  private readonly pendingRetries = new Map<string, PendingRetry>();
  private readonly deadLetters: FanoutDeliveryRecord[] = [];
  private readonly counters = new Map<string, number>();

  constructor(options: SessionRefreshJobOptions) {
    this.transport = options.transport;
    this.policy = options.policy ?? DEFAULT_SESSION_REFRESH_POLICY;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 1_000;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((line) => console.info(line));
  }

  private emit(event: string, fields: Record<string, unknown>): void {
    this.counters.set(event, (this.counters.get(event) ?? 0) + 1);
    try {
      this.log(
        JSON.stringify({
          service: 'session-refresh-fanout',
          event,
          timestamp: this.now(),
          ...fields,
        }),
      );
    } catch {
      // Never break job execution on logging failure.
    }
  }

  registerSubscriber(subscriber: SessionWebhookSubscriber): void {
    validateSubscriber(subscriber);
    this.subscribers.set(subscriber.subscriberId, { ...subscriber });
  }

  /**
   * Evaluates a session refresh request, updates the session state, and fans
   * out signed webhooks to every active org subscriber listening for the event.
   */
  async processSession(
    session: SessionRecord,
    options: {
      eventId: string;
      presentedGeneration?: number;
      force?: boolean;
      traceId?: string;
    },
  ): Promise<FanoutRunReport> {
    const nowMs = this.now();
    const decision = evaluateSessionRefreshWindow(session, {
      nowMs,
      presentedGeneration: options.presentedGeneration,
      force: options.force,
      policy: this.policy,
    });

    const updatedSession: SessionRecord =
      decision.action === 'refresh'
        ? {
            ...session,
            generation: decision.nextGeneration,
            issuedAtMs: nowMs,
            expiresAtMs: decision.nextExpiresAtMs ?? session.expiresAtMs,
          }
        : decision.action === 'revoke_replay'
          ? { ...session, revoked: true }
          : { ...session };

    const envelope = buildSessionRefreshWebhookEnvelope({
      eventId: options.eventId,
      session: updatedSession,
      decision,
      occurredAtMs: nowMs,
      traceId: options.traceId,
    });

    if (!envelope) {
      return {
        event: null,
        session: updatedSession,
        delivered: 0,
        retrying: 0,
        deadLettered: 0,
        skippedDuplicate: 0,
        deliveries: [],
      };
    }

    const targets = Array.from(this.subscribers.values()).filter(
      (sub) =>
        sub.active &&
        sub.orgId === envelope.orgId &&
        sub.events.includes(envelope.type),
    );

    const deliveries = await Promise.all(
      targets.map((sub) => this.deliverOnce(sub, envelope, 1)),
    );

    let delivered = 0;
    let retrying = 0;
    let deadLettered = 0;
    let skippedDuplicate = 0;
    for (const d of deliveries) {
      if (d.duplicate) skippedDuplicate += 1;
      else if (d.record.status === 'delivered') delivered += 1;
      else if (d.record.status === 'retrying') retrying += 1;
      else deadLettered += 1;
    }

    this.emit('session_refresh.fanout_completed', {
      eventId: envelope.eventId,
      type: envelope.type,
      orgId: envelope.orgId,
      delivered,
      retrying,
      deadLettered,
      skippedDuplicate,
      traceId: options.traceId,
    });

    return {
      event: envelope,
      session: updatedSession,
      delivered,
      retrying,
      deadLettered,
      skippedDuplicate,
      deliveries: deliveries.map((d) => d.record),
    };
  }

  /** Processes all due retries whose `nextAttemptAtMs <= now()`. */
  async processDueRetries(): Promise<FanoutDeliveryRecord[]> {
    const nowMs = this.now();
    const due = Array.from(this.pendingRetries.values()).filter(
      (item) =>
        item.record.nextAttemptAtMs !== null &&
        item.record.nextAttemptAtMs <= nowMs,
    );
    const results: FanoutDeliveryRecord[] = [];
    for (const item of due) {
      this.pendingRetries.delete(item.record.deliveryKey);
      const outcome = await this.deliverOnce(
        item.subscriber,
        item.envelope,
        item.record.attempts + 1,
      );
      results.push(outcome.record);
    }
    return results;
  }

  getDeadLetters(): FanoutDeliveryRecord[] {
    return this.deadLetters.map((d) => ({ ...d }));
  }

  getPendingRetries(): FanoutDeliveryRecord[] {
    return Array.from(this.pendingRetries.values()).map((p) => ({
      ...p.record,
    }));
  }

  metricsSnapshot(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.counters);
  }

  private async deliverOnce(
    subscriber: SessionWebhookSubscriber,
    envelope: SessionRefreshWebhookEnvelope,
    attempt: number,
  ): Promise<{ record: FanoutDeliveryRecord; duplicate: boolean }> {
    const deliveryKey = `${envelope.eventId}:${subscriber.subscriberId}`;
    if (this.deliveredKeys.has(deliveryKey)) {
      return {
        duplicate: true,
        record: {
          deliveryKey,
          eventId: envelope.eventId,
          subscriberId: subscriber.subscriberId,
          endpointUrl: subscriber.endpointUrl,
          status: 'delivered',
          attempts: attempt - 1,
          lastStatus: 200,
          lastError: null,
          nextAttemptAtMs: null,
        },
      };
    }

    const nowMs = this.now();
    const body = JSON.stringify(envelope);
    const signature = signSessionWebhookBody(
      subscriber.signingSecret,
      body,
      Math.floor(nowMs / 1000),
    );

    let status: number | null = null;
    let error: string | null = null;
    try {
      const resp = await this.transport({
        url: subscriber.endpointUrl,
        headers: {
          'content-type': 'application/json',
          [SESSION_WEBHOOK_SIGNATURE_HEADER]: signature,
          'x-agenticpay-event-id': envelope.eventId,
          ...(envelope.traceId ? { 'x-trace-id': envelope.traceId } : {}),
        },
        body,
        attempt,
      });
      status = resp.status;
      if (resp.status >= 200 && resp.status < 300) {
        this.deliveredKeys.add(deliveryKey);
        this.emit('session_refresh.webhook_delivered', {
          deliveryKey,
          subscriberId: subscriber.subscriberId,
          attempt,
        });
        return {
          duplicate: false,
          record: {
            deliveryKey,
            eventId: envelope.eventId,
            subscriberId: subscriber.subscriberId,
            endpointUrl: subscriber.endpointUrl,
            status: 'delivered',
            attempts: attempt,
            lastStatus: status,
            lastError: null,
            nextAttemptAtMs: null,
          },
        };
      }
      error = resp.error ?? `HTTP ${resp.status}`;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    const retryable = status === null || status >= 500 || status === 429;
    if (retryable && attempt < this.maxAttempts) {
      const delayMs = this.baseBackoffMs * 2 ** (attempt - 1);
      const record: FanoutDeliveryRecord = {
        deliveryKey,
        eventId: envelope.eventId,
        subscriberId: subscriber.subscriberId,
        endpointUrl: subscriber.endpointUrl,
        status: 'retrying',
        attempts: attempt,
        lastStatus: status,
        lastError: error,
        nextAttemptAtMs: nowMs + delayMs,
      };
      this.pendingRetries.set(deliveryKey, { subscriber, envelope, record });
      this.emit('session_refresh.webhook_retry_scheduled', {
        deliveryKey,
        subscriberId: subscriber.subscriberId,
        attempt,
        delayMs,
      });
      return { duplicate: false, record };
    }

    const deadRecord: FanoutDeliveryRecord = {
      deliveryKey,
      eventId: envelope.eventId,
      subscriberId: subscriber.subscriberId,
      endpointUrl: subscriber.endpointUrl,
      status: 'dead_lettered',
      attempts: attempt,
      lastStatus: status,
      lastError: error,
      nextAttemptAtMs: null,
    };
    this.deadLetters.push(deadRecord);
    this.emit('session_refresh.webhook_dead_lettered', {
      deliveryKey,
      subscriberId: subscriber.subscriberId,
      attempt,
      lastError: error,
    });
    return { duplicate: false, record: deadRecord };
  }
}
