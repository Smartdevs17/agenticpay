/**
 * Memo attachment review webhook (#1772).
 *
 * The edge handler (`workers/src/handlers/memo_attachment`) normalises payment
 * memos and sends flagged ones here for human review. This receiver verifies
 * the HMAC signature, dispatches by event type and keeps a bounded review
 * queue with a state machine:
 *
 *   memo.attached  create a pending review item for a flagged memo
 *   memo.decided   pending -> approved | rejected | escalated
 *
 *   x-memo-attachment-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
 *
 * Event ids are processed once; a retry returns the original result marked
 * `duplicate: true`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const MEMO_ATTACHMENT_SIGNATURE_HEADER = 'x-memo-attachment-signature';
export const MEMO_ATTACHMENT_TOLERANCE_SECONDS = 300;
export const MIN_MEMO_ATTACHMENT_SECRET_LENGTH = 32;
export const MAX_MEMO_ATTACHMENT_BODY_BYTES = 16 * 1024;

export type MemoReviewStatus = 'pending' | 'approved' | 'rejected' | 'escalated';

export interface MemoReviewItem {
  attachmentId: string;
  paymentId: string;
  operationId?: string;
  memoType: string;
  normalizedMemo: string;
  flags: string[];
  risk: 'review' | 'reject';
  status: MemoReviewStatus;
  createdAt: number;
  updatedAt: number;
  reviewerId?: string;
  reason?: string;
}

export type MemoWebhookStatus = 200 | 400 | 401 | 404 | 409 | 413 | 422 | 503;

export interface MemoWebhookResult {
  status: MemoWebhookStatus;
  duplicate?: boolean;
  body: Record<string, unknown>;
}

export interface MemoWebhookEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

export interface MemoWebhookStrategy {
  readonly type: string;
  apply(event: MemoWebhookEvent, context: { items: Map<string, MemoReviewItem>; nowSeconds: number }): MemoWebhookResult;
}

export interface MemoAttachmentMetrics {
  received: number;
  applied: Record<string, number>;
  refused: Record<string, number>;
  duplicates: number;
  signatureRejected: Record<string, number>;
}

export interface MemoAttachmentReceiverOptions {
  /** Secrets, newest first. Defaults to MEMO_ATTACHMENT_WEBHOOK_SECRETS. */
  secrets?: readonly string[];
  now?: () => number;
  log?: (line: string) => void;
  toleranceSeconds?: number;
  maxRememberedEvents?: number;
  maxItems?: number;
}

const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const UNSAFE_MEMO = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\u200b-\u200f\u2060\ufeff]/;
const DECISIONS: readonly MemoReviewStatus[] = ['approved', 'rejected', 'escalated'];

function failed(status: MemoWebhookStatus, code: string, extra: Record<string, unknown> = {}): MemoWebhookResult {
  return { status, body: { error: { code, ...extra } } };
}

export function parseMemoAttachmentSecrets(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= MIN_MEMO_ATTACHMENT_SECRET_LENGTH);
}

export function signMemoAttachmentPayload(secret: string, rawBody: string, timestampSeconds: number): string {
  const mac = createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`).digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export type MemoAttachmentSignatureResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' | 'unconfigured' };

export function verifyMemoAttachmentSignature(
  header: string | undefined,
  rawBody: string | undefined,
  secrets: readonly string[],
  nowSeconds: number,
  toleranceSeconds = MEMO_ATTACHMENT_TOLERANCE_SECONDS,
): MemoAttachmentSignatureResult {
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
  if (timestamp === undefined || candidates.length === 0 || candidates.length > 4) return { ok: false, reason: 'malformed' };
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return { ok: false, reason: 'stale' };
  for (const secret of secrets) {
    const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
    if (candidates.some((candidate) => timingSafeEqual(candidate, expected))) return { ok: true, timestamp };
  }
  return { ok: false, reason: 'mismatch' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const attachedStrategy: MemoWebhookStrategy = {
  type: 'memo.attached',
  apply(event, context) {
    const { attachmentId, paymentId, operationId, memoType, normalizedMemo, flags, risk } = event.data;
    if (typeof attachmentId !== 'string' || !ID.test(attachmentId)
      || typeof paymentId !== 'string' || !ID.test(paymentId)
      || typeof memoType !== 'string' || memoType.length === 0 || memoType.length > 32
      || typeof normalizedMemo !== 'string' || normalizedMemo.length > 64 || UNSAFE_MEMO.test(normalizedMemo)
      || !Array.isArray(flags) || flags.length > 16 || flags.some((flag) => typeof flag !== 'string' || flag.length > 32)
      || (risk !== 'review' && risk !== 'reject')) {
      return failed(422, 'INVALID_EVENT');
    }
    if (operationId !== undefined && (typeof operationId !== 'string' || !ID.test(operationId))) return failed(422, 'INVALID_EVENT');
    if (context.items.has(attachmentId)) return failed(409, 'ATTACHMENT_EXISTS');
    if (context.items.size >= 10_000) return failed(503, 'QUEUE_FULL');
    const item: MemoReviewItem = {
      attachmentId,
      paymentId,
      memoType,
      normalizedMemo,
      flags: [...(flags as string[])],
      risk,
      status: 'pending',
      createdAt: context.nowSeconds,
      updatedAt: context.nowSeconds,
      ...(typeof operationId === 'string' ? { operationId } : {}),
    };
    context.items.set(attachmentId, item);
    return { status: 200, body: { data: { attachmentId, status: 'pending', risk } } };
  },
};

const decidedStrategy: MemoWebhookStrategy = {
  type: 'memo.decided',
  apply(event, context) {
    const { attachmentId, decision, reviewerId, reason } = event.data;
    if (typeof attachmentId !== 'string' || !ID.test(attachmentId)
      || typeof decision !== 'string' || !DECISIONS.includes(decision as MemoReviewStatus)
      || typeof reviewerId !== 'string' || !ID.test(reviewerId)) {
      return failed(422, 'INVALID_EVENT');
    }
    if (reason !== undefined && (typeof reason !== 'string' || reason.length === 0 || reason.length > 500)) {
      return failed(422, 'INVALID_EVENT');
    }
    const item = context.items.get(attachmentId);
    if (!item) return failed(404, 'ATTACHMENT_NOT_FOUND');
    if (item.status !== 'pending') return failed(409, 'ILLEGAL_TRANSITION');
    item.status = decision as MemoReviewStatus;
    item.reviewerId = reviewerId;
    item.updatedAt = context.nowSeconds;
    if (typeof reason === 'string') item.reason = reason;
    return { status: 200, body: { data: { attachmentId, status: item.status } } };
  },
};

export class MemoAttachmentWebhookReceiver {
  readonly metrics: MemoAttachmentMetrics = { received: 0, applied: {}, refused: {}, duplicates: 0, signatureRejected: {} };
  private readonly secrets: readonly string[];
  private readonly items = new Map<string, MemoReviewItem>();
  private readonly strategies = new Map<string, MemoWebhookStrategy>();
  private readonly seen = new Map<string, { status: MemoWebhookStatus; body: Record<string, unknown> }>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly toleranceSeconds: number;
  private readonly maxRememberedEvents: number;

  constructor(options: MemoAttachmentReceiverOptions = {}) {
    this.secrets = options.secrets ?? parseMemoAttachmentSecrets(process.env.MEMO_ATTACHMENT_WEBHOOK_SECRETS);
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line: string) => console.info(line));
    this.toleranceSeconds = options.toleranceSeconds ?? MEMO_ATTACHMENT_TOLERANCE_SECONDS;
    this.maxRememberedEvents = options.maxRememberedEvents ?? 50_000;
    this.strategies.set(attachedStrategy.type, attachedStrategy);
    this.strategies.set(decidedStrategy.type, decidedStrategy);
  }

  registerStrategy(strategy: MemoWebhookStrategy): this {
    if (!strategy || typeof strategy.type !== 'string' || strategy.type.length === 0 || typeof strategy.apply !== 'function') {
      throw new Error('invalid memo attachment strategy');
    }
    this.strategies.set(strategy.type, strategy);
    return this;
  }

  getItem(attachmentId: string): MemoReviewItem | undefined {
    const item = this.items.get(attachmentId);
    return item ? { ...item, flags: [...item.flags] } : undefined;
  }

  handle(rawBody: string | undefined, signatureHeader: string | undefined): MemoWebhookResult {
    this.metrics.received += 1;
    const nowSeconds = Math.floor(this.now() / 1000);
    if (typeof rawBody === 'string' && Buffer.byteLength(rawBody, 'utf8') > MAX_MEMO_ATTACHMENT_BODY_BYTES) {
      return failed(413, 'REQUEST_TOO_LARGE');
    }
    const signature = verifyMemoAttachmentSignature(signatureHeader, rawBody, this.secrets, nowSeconds, this.toleranceSeconds);
    if (!signature.ok) {
      this.metrics.signatureRejected[signature.reason] = (this.metrics.signatureRejected[signature.reason] ?? 0) + 1;
      const status: MemoWebhookStatus = signature.reason === 'unconfigured' ? 503 : 401;
      this.emit('memo_attachment.signature_rejected', { reason: signature.reason });
      return failed(status, signature.reason === 'unconfigured' ? 'WEBHOOK_UNCONFIGURED' : 'INVALID_SIGNATURE');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody!);
    } catch {
      return failed(400, 'INVALID_JSON');
    }
    if (!isRecord(parsed) || typeof parsed.id !== 'string' || !EVENT_ID.test(parsed.id) || typeof parsed.type !== 'string' || !isRecord(parsed.data)) {
      return failed(400, 'INVALID_EVENT');
    }
    const previous = this.seen.get(parsed.id);
    if (previous) {
      this.metrics.duplicates += 1;
      this.emit('memo_attachment.duplicate', { eventId: parsed.id, type: parsed.type });
      return { status: previous.status, duplicate: true, body: previous.body };
    }
    const strategy = this.strategies.get(parsed.type);
    if (!strategy) {
      this.metrics.refused.unknown_type = (this.metrics.refused.unknown_type ?? 0) + 1;
      return failed(400, 'INVALID_EVENT', { reason: 'unknown_type' });
    }
    const result = strategy.apply(parsed as unknown as MemoWebhookEvent, { items: this.items, nowSeconds });
    if (result.status === 200) {
      this.metrics.applied[parsed.type] = (this.metrics.applied[parsed.type] ?? 0) + 1;
      this.emit('memo_attachment.applied', { eventId: parsed.id, type: parsed.type });
    } else {
      const code = String((result.body.error as { code?: unknown } | undefined)?.code ?? result.status);
      this.metrics.refused[code] = (this.metrics.refused[code] ?? 0) + 1;
      this.emit('memo_attachment.refused', { eventId: parsed.id, type: parsed.type, reason: code });
    }
    if (this.seen.size >= this.maxRememberedEvents) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(parsed.id, { status: result.status, body: result.body });
    return result;
  }

  private emit(event: string, fields: Record<string, unknown>): void {
    try {
      this.log(JSON.stringify({ service: 'memo-attachment-webhook', event, ...fields }));
    } catch {
      // Logging must never change the webhook response.
    }
  }
}
