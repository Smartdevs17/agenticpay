/**
 * Session refresh worker handler with idempotent delivery (Issue #1726).
 *
 * Processes session refresh jobs against `SessionRefreshReceiptLedger` and
 * guarantees at-most-once delivery of the resulting refresh receipt to a
 * downstream notification/persistence sink even under queue redeliveries.
 */

import {
  SessionRefreshReceiptLedger,
  type SessionRefreshReceipt,
} from '../../../contracts/receipt_chain/session_refresh/index';

export interface SessionRefreshWorkerJob {
  readonly jobId: string;
  readonly sessionFamilyId: string;
  readonly subjectId: string;
  readonly currentHandle: string;
  readonly idempotencyKey: string;
  readonly correlationId?: string;
  readonly ttlMs?: number;
}

export interface SessionRefreshDeliverySink {
  deliver(receipt: SessionRefreshReceipt, correlationId?: string): Promise<void> | void;
}

export interface WorkerRefreshResponse {
  readonly status: number;
  readonly code: string;
  readonly delivered: boolean;
  readonly deliveryDeduplicated: boolean;
  readonly retryable: boolean;
  readonly receipt?: SessionRefreshReceipt;
  readonly error?: string;
}

export interface WorkerRefreshTelemetryEvent {
  readonly event:
    | 'worker.session_refresh.delivered'
    | 'worker.session_refresh.delivery_deduplicated'
    | 'worker.session_refresh.delivery_failed'
    | 'worker.session_refresh.rejected';
  readonly timestampMs: number;
  readonly jobId: string;
  readonly sessionFamilyId: string;
  readonly receiptId?: string;
  readonly correlationId?: string;
  readonly status: number;
}

export interface WorkerRefreshMetrics {
  readonly processedJobs: number;
  readonly deliveredCount: number;
  readonly deduplicatedDeliveries: number;
  readonly deliveryFailures: number;
  readonly rejectedJobs: number;
}

export interface SessionRefreshWorkerOptions {
  readonly ledger: SessionRefreshReceiptLedger;
  readonly sink: SessionRefreshDeliverySink;
  readonly now?: () => number;
  readonly onEvent?: (event: WorkerRefreshTelemetryEvent) => void;
}

export class SessionRefreshWorkerHandler {
  private readonly ledger: SessionRefreshReceiptLedger;
  private readonly sink: SessionRefreshDeliverySink;
  private readonly now: () => number;
  private readonly onEvent?: (event: WorkerRefreshTelemetryEvent) => void;
  private readonly deliveredReceiptIds = new Set<string>();

  private processedJobs = 0;
  private deliveredCount = 0;
  private deduplicatedDeliveries = 0;
  private deliveryFailures = 0;
  private rejectedJobs = 0;

  constructor(options: SessionRefreshWorkerOptions) {
    this.ledger = options.ledger;
    this.sink = options.sink;
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
  }

  async handle(job: SessionRefreshWorkerJob): Promise<WorkerRefreshResponse> {
    this.processedJobs += 1;

    if (!job.jobId || !job.jobId.trim()) {
      this.rejectedJobs += 1;
      return {
        status: 400,
        code: 'INVALID_JOB',
        delivered: false,
        deliveryDeduplicated: false,
        retryable: false,
        error: 'jobId is required',
      };
    }

    const result = this.ledger.refresh({
      sessionFamilyId: job.sessionFamilyId,
      subjectId: job.subjectId,
      currentHandle: job.currentHandle,
      idempotencyKey: job.idempotencyKey,
      correlationId: job.correlationId,
      ttlMs: job.ttlMs,
    });

    if (!result.ok || !result.receipt) {
      this.rejectedJobs += 1;
      this.onEvent?.({
        event: 'worker.session_refresh.rejected',
        timestampMs: this.now(),
        jobId: job.jobId,
        sessionFamilyId: job.sessionFamilyId,
        correlationId: job.correlationId,
        status: result.status,
      });
      return {
        status: result.status,
        code: result.code,
        delivered: false,
        deliveryDeduplicated: false,
        retryable: false,
        error: result.error,
      };
    }

    const receipt = result.receipt;
    if (this.deliveredReceiptIds.has(receipt.receiptId)) {
      this.deduplicatedDeliveries += 1;
      this.onEvent?.({
        event: 'worker.session_refresh.delivery_deduplicated',
        timestampMs: this.now(),
        jobId: job.jobId,
        sessionFamilyId: job.sessionFamilyId,
        receiptId: receipt.receiptId,
        correlationId: job.correlationId,
        status: 200,
      });
      return {
        status: 200,
        code: 'DELIVERY_DEDUPLICATED',
        delivered: true,
        deliveryDeduplicated: true,
        retryable: false,
        receipt,
      };
    }

    try {
      await this.sink.deliver(receipt, job.correlationId);
      this.deliveredReceiptIds.add(receipt.receiptId);
      this.deliveredCount += 1;
      this.onEvent?.({
        event: 'worker.session_refresh.delivered',
        timestampMs: this.now(),
        jobId: job.jobId,
        sessionFamilyId: job.sessionFamilyId,
        receiptId: receipt.receiptId,
        correlationId: job.correlationId,
        status: 200,
      });
      return {
        status: 200,
        code: 'DELIVERED',
        delivered: true,
        deliveryDeduplicated: false,
        retryable: false,
        receipt,
      };
    } catch (err) {
      this.deliveryFailures += 1;
      this.onEvent?.({
        event: 'worker.session_refresh.delivery_failed',
        timestampMs: this.now(),
        jobId: job.jobId,
        sessionFamilyId: job.sessionFamilyId,
        receiptId: receipt.receiptId,
        correlationId: job.correlationId,
        status: 503,
      });
      return {
        status: 503,
        code: 'DELIVERY_FAILED',
        delivered: false,
        deliveryDeduplicated: false,
        retryable: true,
        receipt,
        error: err instanceof Error ? err.message : 'Downstream delivery failed',
      };
    }
  }

  getMetrics(): WorkerRefreshMetrics {
    return {
      processedJobs: this.processedJobs,
      deliveredCount: this.deliveredCount,
      deduplicatedDeliveries: this.deduplicatedDeliveries,
      deliveryFailures: this.deliveryFailures,
      rejectedJobs: this.rejectedJobs,
    };
  }
}
