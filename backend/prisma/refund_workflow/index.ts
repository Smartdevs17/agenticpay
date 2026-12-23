/**
 * Refund Workflow State Machine & Repository Layer for the Public API (#1716).
 *
 * Enforces idempotent refund creation, cumulative partial-refund bounds against
 * the original captured payment amount, valid state transitions
 * (`requested -> processing -> succeeded | failed | canceled`), and structured
 * audit/telemetry events.
 */

export type RefundStatus = 'requested' | 'processing' | 'succeeded' | 'failed' | 'canceled';

export type RefundReason = 'requested_by_customer' | 'duplicate' | 'fraudulent' | 'service_issue';

export interface CapturedPaymentRecord {
  readonly paymentId: string;
  readonly tenantId: string;
  readonly currency: string;
  readonly capturedMinor: number;
  readonly refundable: boolean;
}

export interface CreateRefundInput {
  readonly refundId: string;
  readonly idempotencyKey: string;
  readonly paymentId: string;
  readonly tenantId: string;
  readonly amountMinor: number;
  readonly reason: RefundReason;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface RefundRecord {
  readonly refundId: string;
  readonly idempotencyKey: string;
  readonly paymentId: string;
  readonly tenantId: string;
  readonly currency: string;
  readonly amountMinor: number;
  readonly reason: RefundReason;
  readonly status: RefundStatus;
  readonly failureReason?: string;
  readonly metadata: Readonly<Record<string, string>>;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface RefundTelemetryEvent {
  readonly type:
    | 'refund.requested'
    | 'refund.transitioned'
    | 'refund.replayed';
  readonly refundId: string;
  readonly paymentId: string;
  readonly tenantId: string;
  readonly status: RefundStatus;
  readonly amountMinor: number;
}

const ALLOWED_TRANSITIONS: Record<RefundStatus, readonly RefundStatus[]> = {
  requested: ['processing', 'canceled'],
  processing: ['succeeded', 'failed'],
  succeeded: [],
  failed: [],
  canceled: [],
};

export class RefundWorkflowRepository {
  private readonly payments = new Map<string, CapturedPaymentRecord>();
  private readonly refunds = new Map<string, RefundRecord>();
  private readonly idempotencyIndex = new Map<string, string>();
  private readonly clock: () => number;
  private readonly onTelemetry?: (event: RefundTelemetryEvent) => void;

  constructor(options: {
    payments?: readonly CapturedPaymentRecord[];
    clock?: () => number;
    onTelemetry?: (event: RefundTelemetryEvent) => void;
  } = {}) {
    for (const p of options.payments ?? []) {
      this.payments.set(p.paymentId, p);
    }
    this.clock = options.clock ?? (() => Date.now());
    this.onTelemetry = options.onTelemetry;
  }

  registerPayment(payment: CapturedPaymentRecord): void {
    this.payments.set(payment.paymentId, payment);
  }

  getCommittedRefundMinor(paymentId: string): number {
    let total = 0;
    for (const r of this.refunds.values()) {
      if (r.paymentId === paymentId && (r.status === 'requested' || r.status === 'processing' || r.status === 'succeeded')) {
        total += r.amountMinor;
      }
    }
    return total;
  }

  createRefund(input: CreateRefundInput): { refund: RefundRecord; replayed: boolean } {
    if (!input.refundId.trim() || !input.idempotencyKey.trim() || !input.paymentId.trim() || !input.tenantId.trim()) {
      throw new Error('refundId, idempotencyKey, paymentId, and tenantId are required');
    }
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new Error('amountMinor must be a positive integer');
    }

    const existingId = this.idempotencyIndex.get(`${input.tenantId}:${input.idempotencyKey}`);
    if (existingId) {
      const existing = this.refunds.get(existingId);
      if (existing) {
        this.onTelemetry?.({
          type: 'refund.replayed',
          refundId: existing.refundId,
          paymentId: existing.paymentId,
          tenantId: existing.tenantId,
          status: existing.status,
          amountMinor: existing.amountMinor,
        });
        return { refund: existing, replayed: true };
      }
    }

    const payment = this.payments.get(input.paymentId);
    if (!payment || payment.tenantId !== input.tenantId) {
      throw new Error(`Payment ${input.paymentId} not found for tenant ${input.tenantId}`);
    }
    if (!payment.refundable) {
      throw new Error(`Payment ${input.paymentId} is not refundable`);
    }

    const alreadyCommitted = this.getCommittedRefundMinor(payment.paymentId);
    const remaining = payment.capturedMinor - alreadyCommitted;
    if (input.amountMinor > remaining) {
      throw new Error(
        `Refund amount ${input.amountMinor} exceeds remaining refundable balance ${remaining}`,
      );
    }

    const now = this.clock();
    const record: RefundRecord = {
      refundId: input.refundId,
      idempotencyKey: input.idempotencyKey,
      paymentId: payment.paymentId,
      tenantId: payment.tenantId,
      currency: payment.currency,
      amountMinor: input.amountMinor,
      reason: input.reason,
      status: 'requested',
      metadata: { ...(input.metadata ?? {}) },
      createdAtMs: now,
      updatedAtMs: now,
    };

    this.refunds.set(record.refundId, record);
    this.idempotencyIndex.set(`${input.tenantId}:${input.idempotencyKey}`, record.refundId);
    this.onTelemetry?.({
      type: 'refund.requested',
      refundId: record.refundId,
      paymentId: record.paymentId,
      tenantId: record.tenantId,
      status: record.status,
      amountMinor: record.amountMinor,
    });
    return { refund: record, replayed: false };
  }

  transitionRefund(refundId: string, nextStatus: RefundStatus, failureReason?: string): RefundRecord {
    const existing = this.refunds.get(refundId);
    if (!existing) {
      throw new Error(`Refund ${refundId} not found`);
    }
    if (!ALLOWED_TRANSITIONS[existing.status].includes(nextStatus)) {
      throw new Error(`Invalid refund transition: ${existing.status} -> ${nextStatus}`);
    }
    const updated: RefundRecord = {
      ...existing,
      status: nextStatus,
      failureReason: nextStatus === 'failed' ? (failureReason?.trim() || 'rail_rejected') : existing.failureReason,
      updatedAtMs: this.clock(),
    };
    this.refunds.set(refundId, updated);
    this.onTelemetry?.({
      type: 'refund.transitioned',
      refundId: updated.refundId,
      paymentId: updated.paymentId,
      tenantId: updated.tenantId,
      status: updated.status,
      amountMinor: updated.amountMinor,
    });
    return updated;
  }

  getRefund(refundId: string): RefundRecord | undefined {
    return this.refunds.get(refundId);
  }

  listByPayment(paymentId: string): RefundRecord[] {
    return [...this.refunds.values()].filter((r) => r.paymentId === paymentId);
  }
}
