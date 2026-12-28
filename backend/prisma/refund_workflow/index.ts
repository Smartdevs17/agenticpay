/**
 * Public API refund workflow persistence, state machine, and audit trail (#1716).
 */

export type RefundWorkflowStatus =
  | 'requested'
  | 'approved'
  | 'processing'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export const REFUND_WORKFLOW_TRANSITIONS: Readonly<
  Record<RefundWorkflowStatus, readonly RefundWorkflowStatus[]>
> = Object.freeze({
  requested: ['approved', 'processing', 'cancelled', 'failed'],
  approved: ['processing', 'cancelled', 'failed'],
  processing: ['succeeded', 'failed'],
  succeeded: [],
  failed: [],
  cancelled: [],
});

export type RefundWorkflowErrorCode =
  | 'INVALID_INPUT'
  | 'REFUND_NOT_FOUND'
  | 'REFUND_ALREADY_EXISTS'
  | 'IDEMPOTENCY_CONFLICT'
  | 'EXCEEDS_PAYMENT_AMOUNT'
  | 'INVALID_TRANSITION';

export class RefundWorkflowError extends Error {
  readonly code: RefundWorkflowErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: RefundWorkflowErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'RefundWorkflowError';
    this.code = code;
    this.details = details;
  }
}

export interface RefundWorkflowRecord {
  refundId: string;
  paymentId: string;
  merchantId: string;
  idempotencyKey: string;
  amountMinor: string;
  currency: string;
  reason: string;
  status: RefundWorkflowStatus;
  providerRef?: string;
  failureCode?: string;
  failureMessage?: string;
  approvedBy?: string;
  approvedAt?: number;
  settledAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface RefundWorkflowAuditEntry {
  refundId: string;
  fromStatus: RefundWorkflowStatus | null;
  toStatus: RefundWorkflowStatus;
  actor: string;
  reason?: string;
  eventId?: string;
  occurredAt: number;
}

export interface RefundWorkflowStore {
  getByRefundId(refundId: string): Promise<RefundWorkflowRecord | null>;
  getByIdempotencyKey(idempotencyKey: string): Promise<RefundWorkflowRecord | null>;
  listByPaymentId(paymentId: string): Promise<RefundWorkflowRecord[]>;
  upsert(record: RefundWorkflowRecord): Promise<void>;
  appendAudit(entry: RefundWorkflowAuditEntry): Promise<void>;
  listAudit(refundId: string): Promise<RefundWorkflowAuditEntry[]>;
}

export interface CreateRefundWorkflowInput {
  refundId: string;
  paymentId: string;
  merchantId: string;
  idempotencyKey: string;
  amountMinor: string;
  currency: string;
  reason: string;
  actor?: string;
  eventId?: string;
  /** Optional total captured payment amount in minor units to enforce non-over-refunding. */
  paymentAmountMinor?: string;
}

export interface CreateRefundWorkflowResult {
  record: RefundWorkflowRecord;
  duplicate: boolean;
}

export interface TransitionRefundWorkflowInput {
  refundId: string;
  toStatus: RefundWorkflowStatus;
  actor: string;
  reason?: string;
  providerRef?: string;
  failureCode?: string;
  failureMessage?: string;
  eventId?: string;
}

export interface RefundWorkflowEvent {
  type:
    | 'refund_workflow.created'
    | 'refund_workflow.duplicate'
    | 'refund_workflow.transitioned'
    | 'refund_workflow.rejected';
  refundId: string;
  paymentId?: string;
  fromStatus?: RefundWorkflowStatus | null;
  toStatus?: RefundWorkflowStatus;
  amountMinor?: string;
  currency?: string;
  code?: RefundWorkflowErrorCode;
}

export type RefundWorkflowEventSink = (event: RefundWorkflowEvent) => void;

export interface RefundWorkflowRepositoryOptions {
  store?: RefundWorkflowStore;
  now?: () => number;
  onEvent?: RefundWorkflowEventSink;
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const POSITIVE_AMOUNT_RE = /^[1-9][0-9]{0,18}$/;

function cloneRecord(record: RefundWorkflowRecord): RefundWorkflowRecord {
  return { ...record };
}

function emitEvent(sink: RefundWorkflowEventSink | undefined, event: RefundWorkflowEvent): void {
  try {
    sink?.(event);
  } catch {
    // Observability hooks must never interrupt workflow state persistence.
  }
}

export function canTransitionRefundStatus(
  from: RefundWorkflowStatus,
  to: RefundWorkflowStatus,
): boolean {
  return REFUND_WORKFLOW_TRANSITIONS[from].includes(to);
}

export function validateCreateRefundInput(input: CreateRefundWorkflowInput): void {
  if (!ID_RE.test(input.refundId)) {
    throw new RefundWorkflowError('INVALID_INPUT', 'refundId must be a valid identifier');
  }
  if (!ID_RE.test(input.paymentId)) {
    throw new RefundWorkflowError('INVALID_INPUT', 'paymentId must be a valid identifier');
  }
  if (!ID_RE.test(input.merchantId)) {
    throw new RefundWorkflowError('INVALID_INPUT', 'merchantId must be a valid identifier');
  }
  if (!ID_RE.test(input.idempotencyKey)) {
    throw new RefundWorkflowError('INVALID_INPUT', 'idempotencyKey must be a valid identifier');
  }
  if (!POSITIVE_AMOUNT_RE.test(input.amountMinor)) {
    throw new RefundWorkflowError('INVALID_INPUT', 'amountMinor must be a positive integer string');
  }
  if (!CURRENCY_RE.test(input.currency)) {
    throw new RefundWorkflowError('INVALID_INPUT', 'currency must be a 3-letter uppercase ISO-4217 code');
  }
  if (typeof input.reason !== 'string' || input.reason.trim().length === 0 || input.reason.length > 256) {
    throw new RefundWorkflowError('INVALID_INPUT', 'reason must be a non-empty string up to 256 characters');
  }
  if (input.paymentAmountMinor !== undefined && !POSITIVE_AMOUNT_RE.test(input.paymentAmountMinor)) {
    throw new RefundWorkflowError('INVALID_INPUT', 'paymentAmountMinor must be a positive integer string');
  }
}

export class InMemoryRefundWorkflowStore implements RefundWorkflowStore {
  private readonly byId = new Map<string, RefundWorkflowRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();
  private readonly audits = new Map<string, RefundWorkflowAuditEntry[]>();

  async getByRefundId(refundId: string): Promise<RefundWorkflowRecord | null> {
    const record = this.byId.get(refundId);
    return record ? cloneRecord(record) : null;
  }

  async getByIdempotencyKey(idempotencyKey: string): Promise<RefundWorkflowRecord | null> {
    const refundId = this.byIdempotencyKey.get(idempotencyKey);
    if (!refundId) return null;
    return this.getByRefundId(refundId);
  }

  async listByPaymentId(paymentId: string): Promise<RefundWorkflowRecord[]> {
    const result: RefundWorkflowRecord[] = [];
    for (const record of this.byId.values()) {
      if (record.paymentId === paymentId) {
        result.push(cloneRecord(record));
      }
    }
    result.sort((a, b) => a.createdAt - b.createdAt || a.refundId.localeCompare(b.refundId));
    return result;
  }

  async upsert(record: RefundWorkflowRecord): Promise<void> {
    this.byId.set(record.refundId, cloneRecord(record));
    this.byIdempotencyKey.set(record.idempotencyKey, record.refundId);
  }

  async appendAudit(entry: RefundWorkflowAuditEntry): Promise<void> {
    const list = this.audits.get(entry.refundId) ?? [];
    list.push({ ...entry });
    this.audits.set(entry.refundId, list);
  }

  async listAudit(refundId: string): Promise<RefundWorkflowAuditEntry[]> {
    return (this.audits.get(refundId) ?? []).map((entry) => ({ ...entry }));
  }
}

export class RefundWorkflowRepository {
  private readonly store: RefundWorkflowStore;
  private readonly now: () => number;
  private readonly onEvent?: RefundWorkflowEventSink;

  constructor(options: RefundWorkflowRepositoryOptions = {}) {
    this.store = options.store ?? new InMemoryRefundWorkflowStore();
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.onEvent = options.onEvent;
  }

  async createRefund(input: CreateRefundWorkflowInput): Promise<CreateRefundWorkflowResult> {
    validateCreateRefundInput(input);

    const existingByKey = await this.store.getByIdempotencyKey(input.idempotencyKey);
    if (existingByKey) {
      const samePayload =
        existingByKey.refundId === input.refundId &&
        existingByKey.paymentId === input.paymentId &&
        existingByKey.merchantId === input.merchantId &&
        existingByKey.amountMinor === input.amountMinor &&
        existingByKey.currency === input.currency;
      if (!samePayload) {
        emitEvent(this.onEvent, {
          type: 'refund_workflow.rejected',
          refundId: input.refundId,
          paymentId: input.paymentId,
          code: 'IDEMPOTENCY_CONFLICT',
        });
        throw new RefundWorkflowError(
          'IDEMPOTENCY_CONFLICT',
          `Idempotency key ${input.idempotencyKey} is already bound to a different refund payload`,
        );
      }
      emitEvent(this.onEvent, {
        type: 'refund_workflow.duplicate',
        refundId: existingByKey.refundId,
        paymentId: existingByKey.paymentId,
        toStatus: existingByKey.status,
      });
      return { record: existingByKey, duplicate: true };
    }

    const existingById = await this.store.getByRefundId(input.refundId);
    if (existingById) {
      emitEvent(this.onEvent, {
        type: 'refund_workflow.rejected',
        refundId: input.refundId,
        paymentId: input.paymentId,
        code: 'REFUND_ALREADY_EXISTS',
      });
      throw new RefundWorkflowError(
        'REFUND_ALREADY_EXISTS',
        `Refund ${input.refundId} already exists`,
      );
    }

    if (input.paymentAmountMinor !== undefined) {
      const remaining = await this.getRefundableRemainingMinor(
        input.paymentId,
        input.paymentAmountMinor,
      );
      const requested = BigInt(input.amountMinor);
      if (requested > remaining) {
        emitEvent(this.onEvent, {
          type: 'refund_workflow.rejected',
          refundId: input.refundId,
          paymentId: input.paymentId,
          amountMinor: input.amountMinor,
          currency: input.currency,
          code: 'EXCEEDS_PAYMENT_AMOUNT',
        });
        throw new RefundWorkflowError(
          'EXCEEDS_PAYMENT_AMOUNT',
          `Requested refund ${input.amountMinor} exceeds remaining refundable amount ${remaining.toString()}`,
          { remainingMinor: remaining.toString(), requestedMinor: input.amountMinor },
        );
      }
    }

    const ts = this.now();
    const record: RefundWorkflowRecord = {
      refundId: input.refundId,
      paymentId: input.paymentId,
      merchantId: input.merchantId,
      idempotencyKey: input.idempotencyKey,
      amountMinor: input.amountMinor,
      currency: input.currency,
      reason: input.reason.trim(),
      status: 'requested',
      createdAt: ts,
      updatedAt: ts,
    };

    await this.store.upsert(record);
    await this.store.appendAudit({
      refundId: record.refundId,
      fromStatus: null,
      toStatus: 'requested',
      actor: input.actor ?? 'public_api',
      reason: record.reason,
      eventId: input.eventId,
      occurredAt: ts,
    });

    emitEvent(this.onEvent, {
      type: 'refund_workflow.created',
      refundId: record.refundId,
      paymentId: record.paymentId,
      fromStatus: null,
      toStatus: 'requested',
      amountMinor: record.amountMinor,
      currency: record.currency,
    });

    return { record, duplicate: false };
  }

  async transitionRefund(input: TransitionRefundWorkflowInput): Promise<RefundWorkflowRecord> {
    if (!ID_RE.test(input.refundId)) {
      throw new RefundWorkflowError('INVALID_INPUT', 'refundId must be a valid identifier');
    }
    if (typeof input.actor !== 'string' || input.actor.trim().length === 0 || input.actor.length > 128) {
      throw new RefundWorkflowError('INVALID_INPUT', 'actor must be a non-empty string');
    }

    const existing = await this.store.getByRefundId(input.refundId);
    if (!existing) {
      emitEvent(this.onEvent, {
        type: 'refund_workflow.rejected',
        refundId: input.refundId,
        toStatus: input.toStatus,
        code: 'REFUND_NOT_FOUND',
      });
      throw new RefundWorkflowError('REFUND_NOT_FOUND', `Refund ${input.refundId} was not found`);
    }

    if (!canTransitionRefundStatus(existing.status, input.toStatus)) {
      emitEvent(this.onEvent, {
        type: 'refund_workflow.rejected',
        refundId: existing.refundId,
        paymentId: existing.paymentId,
        fromStatus: existing.status,
        toStatus: input.toStatus,
        code: 'INVALID_TRANSITION',
      });
      throw new RefundWorkflowError(
        'INVALID_TRANSITION',
        `Cannot transition refund ${existing.refundId} from ${existing.status} to ${input.toStatus}`,
        { fromStatus: existing.status, toStatus: input.toStatus },
      );
    }

    const ts = this.now();
    const updated: RefundWorkflowRecord = {
      ...existing,
      status: input.toStatus,
      updatedAt: ts,
    };

    if (input.toStatus === 'approved') {
      updated.approvedBy = input.actor.trim();
      updated.approvedAt = ts;
    }
    if (input.providerRef !== undefined) {
      updated.providerRef = input.providerRef;
    }
    if (input.toStatus === 'succeeded') {
      updated.settledAt = ts;
    }
    if (input.toStatus === 'failed') {
      updated.failureCode = input.failureCode ?? 'PROVIDER_FAILURE';
      if (input.failureMessage !== undefined) {
        updated.failureMessage = input.failureMessage;
      }
    }

    await this.store.upsert(updated);
    await this.store.appendAudit({
      refundId: updated.refundId,
      fromStatus: existing.status,
      toStatus: updated.status,
      actor: input.actor.trim(),
      reason: input.reason ?? input.failureMessage,
      eventId: input.eventId,
      occurredAt: ts,
    });

    emitEvent(this.onEvent, {
      type: 'refund_workflow.transitioned',
      refundId: updated.refundId,
      paymentId: updated.paymentId,
      fromStatus: existing.status,
      toStatus: updated.status,
      amountMinor: updated.amountMinor,
      currency: updated.currency,
    });

    return updated;
  }

  async getRefund(refundId: string): Promise<RefundWorkflowRecord | null> {
    return this.store.getByRefundId(refundId);
  }

  async listPaymentRefunds(paymentId: string): Promise<RefundWorkflowRecord[]> {
    return this.store.listByPaymentId(paymentId);
  }

  async getRefundableRemainingMinor(
    paymentId: string,
    paymentAmountMinor: string,
  ): Promise<bigint> {
    if (!POSITIVE_AMOUNT_RE.test(paymentAmountMinor)) {
      throw new RefundWorkflowError('INVALID_INPUT', 'paymentAmountMinor must be a positive integer string');
    }
    const existing = await this.store.listByPaymentId(paymentId);
    let committed = 0n;
    for (const record of existing) {
      if (record.status !== 'failed' && record.status !== 'cancelled') {
        committed += BigInt(record.amountMinor);
      }
    }
    const total = BigInt(paymentAmountMinor);
    return total > committed ? total - committed : 0n;
  }

  async getAuditTrail(refundId: string): Promise<RefundWorkflowAuditEntry[]> {
    return this.store.listAudit(refundId);
  }
}
