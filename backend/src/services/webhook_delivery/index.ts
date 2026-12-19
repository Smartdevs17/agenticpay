/**
 * Human-in-the-loop review gate in front of webhook delivery (#1760).
 *
 * A delivery that matches the review policy is held until a second person
 * approves or rejects it; everything else is sent straight away. Sending,
 * signing, egress checks and backoff belong to the injected transport, so this
 * module does not duplicate `services/webhooks`.
 */
import { createHash } from 'node:crypto';

export const WEBHOOK_DELIVERY_STATUSES = [
  'pending_review',
  'approved',
  'delivered',
  'failed',
  'rejected',
  'expired',
] as const;

export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];
export type WebhookHoldReason = 'event_type' | 'amount' | 'requested';

export const MAX_PAYLOAD_BYTES = 64 * 1024;
export const MAX_REVIEW_NOTE_LENGTH = 500;
export const DEFAULT_REVIEW_TTL_MS = 24 * 60 * 60 * 1000;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface WebhookReviewPolicy {
  /** Event types that are always held. */
  reviewEventTypes: readonly string[];
  /** Hold when `amountMinor` is at or above this. */
  reviewAmountMinor?: number;
  reviewTtlMs?: number;
}

export interface WebhookDeliveryInput {
  deliveryId: string;
  endpointId: string;
  eventType: string;
  payload: Record<string, unknown>;
  amountMinor?: number;
  requireReview?: boolean;
}

export interface WebhookDeliveryRecord {
  tenantId: string;
  deliveryId: string;
  endpointId: string;
  eventType: string;
  payload: Record<string, unknown>;
  fingerprint: string;
  status: WebhookDeliveryStatus;
  holdReasons: WebhookHoldReason[];
  submittedBy: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
  reviewedBy?: string;
  reviewNote?: string;
  lastStatusCode?: number;
  /** Optimistic concurrency version. */
  version: number;
}

export interface WebhookDeliveryStore {
  load(tenantId: string, deliveryId: string): Promise<WebhookDeliveryRecord | null>;
  /** False when the delivery already exists. */
  insert(record: WebhookDeliveryRecord): Promise<boolean>;
  /** False when the stored version is no longer `expectedVersion`. */
  replace(record: WebhookDeliveryRecord, expectedVersion: number): Promise<boolean>;
  list(tenantId: string): Promise<WebhookDeliveryRecord[]>;
}

export class InMemoryWebhookDeliveryStore implements WebhookDeliveryStore {
  private readonly records = new Map<string, WebhookDeliveryRecord>();

  async load(tenantId: string, deliveryId: string) {
    const record = this.records.get(`${tenantId}/${deliveryId}`);
    return record ? structuredClone(record) : null;
  }

  async insert(record: WebhookDeliveryRecord) {
    const key = `${record.tenantId}/${record.deliveryId}`;
    if (this.records.has(key)) return false;
    this.records.set(key, structuredClone(record));
    return true;
  }

  async replace(record: WebhookDeliveryRecord, expectedVersion: number) {
    const key = `${record.tenantId}/${record.deliveryId}`;
    if (this.records.get(key)?.version !== expectedVersion) return false;
    this.records.set(key, structuredClone(record));
    return true;
  }

  async list(tenantId: string) {
    return [...this.records.values()].filter((r) => r.tenantId === tenantId).map((r) => structuredClone(r));
  }
}

export type WebhookDeliveryErrorCode =
  | 'INVALID_INPUT'
  | 'DELIVERY_CONFLICT'
  | 'DELIVERY_NOT_FOUND'
  | 'NOT_PENDING_REVIEW'
  | 'REVIEW_EXPIRED'
  | 'SELF_REVIEW'
  | 'NOT_RETRYABLE'
  | 'CONCURRENT_UPDATE';

export const WEBHOOK_DELIVERY_HTTP_STATUS: Record<WebhookDeliveryErrorCode, number> = {
  INVALID_INPUT: 400,
  DELIVERY_CONFLICT: 409,
  DELIVERY_NOT_FOUND: 404,
  NOT_PENDING_REVIEW: 409,
  REVIEW_EXPIRED: 410,
  SELF_REVIEW: 403,
  NOT_RETRYABLE: 409,
  CONCURRENT_UPDATE: 409,
};

export class WebhookDeliveryError extends Error {
  readonly code: WebhookDeliveryErrorCode;

  constructor(code: WebhookDeliveryErrorCode, message: string) {
    super(message);
    this.name = 'WebhookDeliveryError';
    this.code = code;
  }
}

export type WebhookDeliveryEventName =
  | 'webhook_delivery.held'
  | 'webhook_delivery.approved'
  | 'webhook_delivery.rejected'
  | 'webhook_delivery.expired'
  | 'webhook_delivery.delivered'
  | 'webhook_delivery.failed'
  | 'webhook_delivery.denied';

export interface WebhookDeliveryEvent {
  name: WebhookDeliveryEventName;
  tenantId: string;
  deliveryId?: string;
  actorId?: string;
  reason?: string;
}

export function createWebhookDeliveryEvents(write: (line: string) => void = (line) => console.info(line)) {
  const counters = new Map<string, number>();
  return {
    emit(event: WebhookDeliveryEvent): void {
      counters.set(event.name, (counters.get(event.name) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'webhook-delivery', event: name, ...fields }));
      } catch {
        // Observability must never break delivery.
      }
    },
    snapshot: (): Readonly<Record<string, number>> => Object.fromEntries(counters),
  };
}

export type WebhookTransport = (delivery: {
  tenantId: string;
  deliveryId: string;
  endpointId: string;
  eventType: string;
  payload: Record<string, unknown>;
}) => Promise<{ ok: boolean; statusCode?: number }>;

export interface WebhookActor {
  tenantId: string;
  actorId: string;
}

export interface WebhookReviewGateOptions {
  policy: WebhookReviewPolicy;
  transport: WebhookTransport;
  store?: WebhookDeliveryStore;
  events?: ReturnType<typeof createWebhookDeliveryEvents>;
  now?: () => number;
}

export function createWebhookReviewGate(options: WebhookReviewGateOptions) {
  const { policy, transport } = options;
  const store = options.store ?? new InMemoryWebhookDeliveryStore();
  const events = options.events ?? createWebhookDeliveryEvents();
  const now = options.now ?? Date.now;

  function deny(code: WebhookDeliveryErrorCode, message: string, actor: WebhookActor, deliveryId?: string): never {
    events.emit({ name: 'webhook_delivery.denied', ...actor, deliveryId, reason: code });
    throw new WebhookDeliveryError(code, message);
  }

  function requireActor(actor: WebhookActor): void {
    if (!ID.test(actor?.tenantId ?? '') || !ID.test(actor?.actorId ?? '')) {
      throw new WebhookDeliveryError('INVALID_INPUT', 'tenantId and actorId are required');
    }
  }

  async function save(record: WebhookDeliveryRecord, actor: WebhookActor): Promise<WebhookDeliveryRecord> {
    const next = { ...record, version: record.version + 1 };
    if (!(await store.replace(next, record.version))) {
      deny('CONCURRENT_UPDATE', 'delivery changed while being updated', actor, record.deliveryId);
    }
    return next;
  }

  async function find(deliveryId: string, actor: WebhookActor): Promise<WebhookDeliveryRecord> {
    requireActor(actor);
    // Lookups are tenant-scoped, so another tenant's delivery looks absent.
    const record = await store.load(actor.tenantId, deliveryId);
    if (!record) deny('DELIVERY_NOT_FOUND', 'delivery not found', actor, deliveryId);
    return record;
  }

  /** Only call with a record this caller has just moved to `approved`. */
  async function dispatch(record: WebhookDeliveryRecord, actor: WebhookActor): Promise<WebhookDeliveryRecord> {
    const { tenantId, deliveryId, endpointId, eventType, payload } = record;
    let result: { ok: boolean; statusCode?: number };
    try {
      result = await transport({ tenantId, deliveryId, endpointId, eventType, payload });
    } catch {
      result = { ok: false };
    }
    const saved = await save(
      {
        ...record,
        status: result.ok ? 'delivered' : 'failed',
        attempts: record.attempts + 1,
        lastStatusCode: result.statusCode,
      },
      actor,
    );
    events.emit({
      name: result.ok ? 'webhook_delivery.delivered' : 'webhook_delivery.failed',
      ...actor,
      deliveryId,
      reason: result.statusCode === undefined ? undefined : `HTTP_${result.statusCode}`,
    });
    return saved;
  }

  async function expire(record: WebhookDeliveryRecord, actor: WebhookActor): Promise<WebhookDeliveryRecord> {
    const saved = await save({ ...record, status: 'expired' }, actor);
    events.emit({ name: 'webhook_delivery.expired', ...actor, deliveryId: record.deliveryId });
    return saved;
  }

  return {
    /** Idempotent per delivery id: an identical resubmission returns the existing record. */
    async submit(input: WebhookDeliveryInput, actor: WebhookActor): Promise<WebhookDeliveryRecord> {
      requireActor(actor);
      const { deliveryId, endpointId, eventType, payload, amountMinor, requireReview } = input;
      const validPayload = typeof payload === 'object' && payload !== null && !Array.isArray(payload);
      const validAmount = amountMinor === undefined || (Number.isSafeInteger(amountMinor) && amountMinor >= 0);
      if (![deliveryId, endpointId, eventType].every((v) => ID.test(v ?? '')) || !validPayload || !validAmount) {
        deny('INVALID_INPUT', 'invalid webhook delivery', actor, deliveryId);
      }
      const serialized = JSON.stringify(payload);
      if (Buffer.byteLength(serialized) > MAX_PAYLOAD_BYTES) {
        deny('INVALID_INPUT', `payload exceeds ${MAX_PAYLOAD_BYTES} bytes`, actor, deliveryId);
      }

      const holdReasons: WebhookHoldReason[] = [];
      if (policy.reviewEventTypes.includes(eventType)) holdReasons.push('event_type');
      if (policy.reviewAmountMinor !== undefined && (amountMinor ?? 0) >= policy.reviewAmountMinor) {
        holdReasons.push('amount');
      }
      if (requireReview) holdReasons.push('requested');

      const createdAt = now();
      const record: WebhookDeliveryRecord = {
        tenantId: actor.tenantId,
        deliveryId,
        endpointId,
        eventType,
        payload,
        fingerprint: createHash('sha256').update(JSON.stringify([endpointId, eventType, serialized])).digest('hex'),
        status: holdReasons.length > 0 ? 'pending_review' : 'approved',
        holdReasons,
        submittedBy: actor.actorId,
        createdAt,
        expiresAt: createdAt + (policy.reviewTtlMs ?? DEFAULT_REVIEW_TTL_MS),
        attempts: 0,
        version: 1,
      };

      if (!(await store.insert(record))) {
        const existing = await find(deliveryId, actor);
        if (existing.fingerprint !== record.fingerprint) {
          deny('DELIVERY_CONFLICT', 'delivery id already used for different content', actor, deliveryId);
        }
        return existing;
      }
      if (record.status === 'approved') return dispatch(record, actor);
      events.emit({ name: 'webhook_delivery.held', ...actor, deliveryId, reason: holdReasons.join(',') });
      return record;
    },

    async review(
      deliveryId: string,
      request: { decision: 'approve' | 'reject'; note?: string },
      actor: WebhookActor,
    ): Promise<WebhookDeliveryRecord> {
      const record = await find(deliveryId, actor);
      const { decision, note } = request;
      if (
        (decision !== 'approve' && decision !== 'reject') ||
        (note !== undefined && (typeof note !== 'string' || note.length > MAX_REVIEW_NOTE_LENGTH))
      ) {
        deny('INVALID_INPUT', 'invalid review request', actor, deliveryId);
      }
      if (record.status !== 'pending_review') {
        deny('NOT_PENDING_REVIEW', `delivery is ${record.status}`, actor, deliveryId);
      }
      if (now() >= record.expiresAt) {
        await expire(record, actor);
        deny('REVIEW_EXPIRED', 'review window has closed', actor, deliveryId);
      }
      if (record.submittedBy === actor.actorId) {
        deny('SELF_REVIEW', 'the submitter cannot review their own delivery', actor, deliveryId);
      }
      const reviewed = await save(
        {
          ...record,
          status: decision === 'approve' ? 'approved' : 'rejected',
          reviewedBy: actor.actorId,
          reviewNote: note,
        },
        actor,
      );
      events.emit({
        name: decision === 'approve' ? 'webhook_delivery.approved' : 'webhook_delivery.rejected',
        ...actor,
        deliveryId,
      });
      return decision === 'approve' ? dispatch(reviewed, actor) : reviewed;
    },

    /** Re-send a failed delivery; its earlier approval still stands. */
    async retry(deliveryId: string, actor: WebhookActor): Promise<WebhookDeliveryRecord> {
      const record = await find(deliveryId, actor);
      if (record.status !== 'failed') deny('NOT_RETRYABLE', `delivery is ${record.status}`, actor, deliveryId);
      return dispatch(await save({ ...record, status: 'approved' }, actor), actor);
    },

    /** The review queue, oldest first. Overdue entries are expired on read. */
    async listPending(actor: WebhookActor): Promise<WebhookDeliveryRecord[]> {
      requireActor(actor);
      const pending: WebhookDeliveryRecord[] = [];
      for (const record of await store.list(actor.tenantId)) {
        if (record.status !== 'pending_review') continue;
        if (now() >= record.expiresAt) await expire(record, actor);
        else pending.push(record);
      }
      return pending.sort((a, b) => a.createdAt - b.createdAt);
    },
  };
}
