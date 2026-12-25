/**
 * Public API refund workflow webhook receiver (#1716).
 *
 * Verifies HMAC-SHA256 webhook signatures, deduplicates deliveries by event id,
 * validates payloads, and drives the persisted refund workflow state machine
 * (`backend/prisma/refund_workflow/index.ts`).
 *
 *   x-refund-workflow-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  RefundWorkflowError,
  RefundWorkflowRepository,
  type RefundWorkflowRecord,
  type RefundWorkflowStatus,
} from '../../prisma/refund_workflow/index.js';

export const REFUND_WORKFLOW_SIGNATURE_HEADER = 'x-refund-workflow-signature';
export const REFUND_WORKFLOW_TOLERANCE_SECONDS = 300;
export const MIN_REFUND_WORKFLOW_SECRET_LENGTH = 32;
export const MAX_REFUND_WORKFLOW_BODY_BYTES = 16 * 1024;

const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export type RefundWebhookStatus = 200 | 201 | 400 | 401 | 404 | 409 | 413 | 422 | 500 | 503;

export interface RefundWebhookResult {
  status: RefundWebhookStatus;
  duplicate?: boolean;
  body: Record<string, unknown>;
}

export interface RefundWorkflowWebhookMetrics {
  received: number;
  applied: Record<string, number>;
  refused: Record<string, number>;
  duplicates: number;
  signatureRejected: Record<string, number>;
}

export interface RefundWorkflowWebhookOptions {
  /** Secrets, newest first. Defaults to REFUND_WORKFLOW_WEBHOOK_SECRETS. */
  secrets?: readonly string[];
  repository?: RefundWorkflowRepository;
  now?: () => number;
  log?: (line: string) => void;
  toleranceSeconds?: number;
  maxRememberedEvents?: number;
}

export type RefundWorkflowSignatureResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' | 'unconfigured' };

function failed(
  status: RefundWebhookStatus,
  code: string,
  extra: Record<string, unknown> = {},
): RefundWebhookResult {
  return { status, body: { error: { code, ...extra } } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseRefundWorkflowSecrets(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= MIN_REFUND_WORKFLOW_SECRET_LENGTH);
}

export function signRefundWorkflowPayload(
  secret: string,
  rawBody: string,
  timestampSeconds: number,
): string {
  const mac = createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`).digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export function verifyRefundWorkflowSignature(
  header: string | undefined,
  rawBody: string | undefined,
  secrets: readonly string[],
  nowSeconds: number,
  toleranceSeconds = REFUND_WORKFLOW_TOLERANCE_SECONDS,
): RefundWorkflowSignatureResult {
  if (secrets.length === 0) return { ok: false, reason: 'unconfigured' };
  if (!header || rawBody === undefined) return { ok: false, reason: 'missing' };
  if (header.length > 1024) return { ok: false, reason: 'malformed' };

  let timestamp: number | undefined;
  const candidates: Buffer[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.trim().split('=', 2);
    if (key === 't' && /^\d{1,12}$/.test(value ?? '')) {
      timestamp = Number(value);
    } else if (key === 'v1' && HEX64_RE.test(value ?? '')) {
      candidates.push(Buffer.from(value, 'hex'));
    }
  }
  if (timestamp === undefined || candidates.length === 0 || candidates.length > 4) {
    return { ok: false, reason: 'malformed' };
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, reason: 'stale' };
  }
  for (const secret of secrets) {
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody}`)
      .digest();
    if (candidates.some((candidate) => timingSafeEqual(candidate, expected))) {
      return { ok: true, timestamp };
    }
  }
  return { ok: false, reason: 'mismatch' };
}

const EVENT_TO_TRANSITION: Readonly<Record<string, RefundWorkflowStatus>> = Object.freeze({
  'refund.approved': 'approved',
  'refund.processing': 'processing',
  'refund.succeeded': 'succeeded',
  'refund.failed': 'failed',
  'refund.cancelled': 'cancelled',
});

export class RefundWorkflowWebhookReceiver {
  readonly metrics: RefundWorkflowWebhookMetrics = {
    received: 0,
    applied: {},
    refused: {},
    duplicates: 0,
    signatureRejected: {},
  };

  private readonly secrets: readonly string[];
  private readonly repository: RefundWorkflowRepository;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly toleranceSeconds: number;
  private readonly maxRememberedEvents: number;
  private readonly seen = new Map<string, { status: RefundWebhookStatus; body: Record<string, unknown> }>();

  constructor(options: RefundWorkflowWebhookOptions = {}) {
    this.secrets = options.secrets ?? parseRefundWorkflowSecrets(process.env.REFUND_WORKFLOW_WEBHOOK_SECRETS);
    this.now = options.now ?? Date.now;
    this.repository =
      options.repository ??
      new RefundWorkflowRepository({ now: () => Math.floor(this.now() / 1000) });
    this.log = options.log ?? ((line: string) => console.info(line));
    this.toleranceSeconds = options.toleranceSeconds ?? REFUND_WORKFLOW_TOLERANCE_SECONDS;
    this.maxRememberedEvents = options.maxRememberedEvents ?? 50_000;
  }

  async getRefund(refundId: string): Promise<RefundWorkflowRecord | null> {
    return this.repository.getRefund(refundId);
  }

  async handle(
    rawBody: string | undefined,
    signatureHeader: string | undefined,
  ): Promise<RefundWebhookResult> {
    this.metrics.received += 1;
    const nowSeconds = Math.floor(this.now() / 1000);

    if (typeof rawBody === 'string' && Buffer.byteLength(rawBody, 'utf8') > MAX_REFUND_WORKFLOW_BODY_BYTES) {
      this.recordRefusal('REQUEST_TOO_LARGE');
      return failed(413, 'REQUEST_TOO_LARGE');
    }

    const signature = verifyRefundWorkflowSignature(
      signatureHeader,
      rawBody,
      this.secrets,
      nowSeconds,
      this.toleranceSeconds,
    );
    if (!signature.ok) {
      this.metrics.signatureRejected[signature.reason] =
        (this.metrics.signatureRejected[signature.reason] ?? 0) + 1;
      const status: RefundWebhookStatus = signature.reason === 'unconfigured' ? 503 : 401;
      const code = signature.reason === 'unconfigured' ? 'WEBHOOK_UNCONFIGURED' : 'INVALID_SIGNATURE';
      this.emit('refund_workflow.signature_rejected', { reason: signature.reason });
      return failed(status, code);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody!);
    } catch {
      this.recordRefusal('INVALID_JSON');
      return failed(400, 'INVALID_JSON');
    }

    if (
      !isRecord(parsed) ||
      typeof parsed.id !== 'string' ||
      !EVENT_ID_RE.test(parsed.id) ||
      typeof parsed.type !== 'string' ||
      !isRecord(parsed.data)
    ) {
      this.recordRefusal('INVALID_EVENT');
      return failed(400, 'INVALID_EVENT');
    }

    const previous = this.seen.get(parsed.id);
    if (previous) {
      this.metrics.duplicates += 1;
      this.emit('refund_workflow.duplicate', { eventId: parsed.id, type: parsed.type });
      return { status: previous.status, duplicate: true, body: previous.body };
    }

    const result = await this.dispatch(parsed.id, parsed.type, parsed.data);

    if (result.status === 200 || result.status === 201) {
      this.metrics.applied[parsed.type] = (this.metrics.applied[parsed.type] ?? 0) + 1;
      this.emit('refund_workflow.applied', {
        eventId: parsed.id,
        type: parsed.type,
        duplicate: result.duplicate === true,
      });
    } else {
      const errorCode = String(
        (result.body.error as { code?: unknown } | undefined)?.code ?? result.status,
      );
      this.recordRefusal(errorCode);
      this.emit('refund_workflow.refused', {
        eventId: parsed.id,
        type: parsed.type,
        reason: errorCode,
      });
    }

    if (this.seen.size >= this.maxRememberedEvents) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(parsed.id, { status: result.status, body: result.body });
    return result;
  }

  private async dispatch(
    eventId: string,
    type: string,
    data: Record<string, unknown>,
  ): Promise<RefundWebhookResult> {
    try {
      if (type === 'refund.requested') {
        return await this.onRequested(eventId, data);
      }
      const nextStatus = EVENT_TO_TRANSITION[type];
      if (!nextStatus) {
        return failed(400, 'INVALID_EVENT', { reason: 'unknown_type' });
      }
      return await this.onTransition(eventId, nextStatus, data);
    } catch (err) {
      if (err instanceof RefundWorkflowError) {
        return this.mapWorkflowError(err);
      }
      return failed(500, 'INTERNAL_ERROR');
    }
  }

  private async onRequested(
    eventId: string,
    data: Record<string, unknown>,
  ): Promise<RefundWebhookResult> {
    const {
      refundId,
      paymentId,
      merchantId,
      idempotencyKey,
      amountMinor,
      currency,
      reason,
      actor,
      paymentAmountMinor,
    } = data;

    if (
      typeof refundId !== 'string' ||
      typeof paymentId !== 'string' ||
      typeof merchantId !== 'string' ||
      typeof idempotencyKey !== 'string' ||
      typeof amountMinor !== 'string' ||
      typeof currency !== 'string' ||
      typeof reason !== 'string' ||
      (actor !== undefined && typeof actor !== 'string') ||
      (paymentAmountMinor !== undefined && typeof paymentAmountMinor !== 'string')
    ) {
      return failed(422, 'INVALID_EVENT');
    }

    const { record, duplicate } = await this.repository.createRefund({
      refundId,
      paymentId,
      merchantId,
      idempotencyKey,
      amountMinor,
      currency,
      reason,
      actor: actor ?? 'public_api_webhook',
      eventId,
      paymentAmountMinor,
    });

    return {
      status: duplicate ? 200 : 201,
      duplicate: duplicate || undefined,
      body: { data: record },
    };
  }

  private async onTransition(
    eventId: string,
    toStatus: RefundWorkflowStatus,
    data: Record<string, unknown>,
  ): Promise<RefundWebhookResult> {
    const { refundId, actor, reason, providerRef, failureCode, failureMessage } = data;
    if (
      typeof refundId !== 'string' ||
      (actor !== undefined && typeof actor !== 'string') ||
      (reason !== undefined && typeof reason !== 'string') ||
      (providerRef !== undefined && typeof providerRef !== 'string') ||
      (failureCode !== undefined && typeof failureCode !== 'string') ||
      (failureMessage !== undefined && typeof failureMessage !== 'string')
    ) {
      return failed(422, 'INVALID_EVENT');
    }

    const updated = await this.repository.transitionRefund({
      refundId,
      toStatus,
      actor: actor ?? 'refund_webhook',
      reason,
      providerRef,
      failureCode,
      failureMessage,
      eventId,
    });

    return { status: 200, body: { data: updated } };
  }

  private mapWorkflowError(err: RefundWorkflowError): RefundWebhookResult {
    switch (err.code) {
      case 'INVALID_INPUT':
        return failed(422, err.code, { message: err.message });
      case 'REFUND_NOT_FOUND':
        return failed(404, err.code, { message: err.message });
      case 'REFUND_ALREADY_EXISTS':
      case 'IDEMPOTENCY_CONFLICT':
      case 'EXCEEDS_PAYMENT_AMOUNT':
      case 'INVALID_TRANSITION':
        return failed(409, err.code, { message: err.message, ...(err.details ?? {}) });
    }
  }

  private recordRefusal(code: string): void {
    this.metrics.refused[code] = (this.metrics.refused[code] ?? 0) + 1;
  }

  private emit(event: string, fields: Record<string, unknown>): void {
    try {
      this.log(JSON.stringify({ service: 'refund-workflow-webhook', event, ...fields }));
    } catch {
      // Observability logging must never affect webhook responses.
    }
  }
}
