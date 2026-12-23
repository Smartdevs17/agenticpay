/**
 * Refund Workflow Public API Webhook Event Emitter (#1716).
 */

import {
  RefundWorkflowRepository,
  type CreateRefundInput,
  type RefundRecord,
  type RefundStatus,
} from '../../prisma/refund_workflow/index';

export interface RefundWebhookEvent {
  readonly eventId: string;
  readonly type: `refund.${RefundStatus}`;
  readonly tenantId: string;
  readonly occurredAtMs: number;
  readonly data: {
    readonly refundId: string;
    readonly paymentId: string;
    readonly amountMinor: number;
    readonly currency: string;
    readonly status: RefundStatus;
    readonly reason: RefundRecord['reason'];
    readonly failureReason?: string;
  };
}

export interface RefundWebhookPublisher {
  publish(event: RefundWebhookEvent): Promise<void>;
}

export class PublicApiRefundService {
  private readonly repo: RefundWorkflowRepository;
  private readonly publisher: RefundWebhookPublisher;

  constructor(repo: RefundWorkflowRepository, publisher: RefundWebhookPublisher) {
    this.repo = repo;
    this.publisher = publisher;
  }

  async requestRefund(input: CreateRefundInput): Promise<{ refund: RefundRecord; replayed: boolean }> {
    const res = this.repo.createRefund(input);
    if (!res.replayed) {
      await this.emitLifecycleWebhook(res.refund);
    }
    return res;
  }

  async updateRefundStatus(
    refundId: string,
    nextStatus: RefundStatus,
    failureReason?: string,
  ): Promise<RefundRecord> {
    const updated = this.repo.transitionRefund(refundId, nextStatus, failureReason);
    await this.emitLifecycleWebhook(updated);
    return updated;
  }

  private async emitLifecycleWebhook(refund: RefundRecord): Promise<void> {
    await this.publisher.publish({
      eventId: `${refund.refundId}:${refund.status}:${refund.updatedAtMs}`,
      type: `refund.${refund.status}`,
      tenantId: refund.tenantId,
      occurredAtMs: refund.updatedAtMs,
      data: {
        refundId: refund.refundId,
        paymentId: refund.paymentId,
        amountMinor: refund.amountMinor,
        currency: refund.currency,
        status: refund.status,
        reason: refund.reason,
        failureReason: refund.failureReason,
      },
    });
  }
}
