import { describe, expect, it } from 'vitest';
import {
  SessionRefreshReceiptLedger,
  type SessionRefreshReceipt,
} from '../../../contracts/receipt_chain/session_refresh/index';
import {
  SessionRefreshWorkerHandler,
  type WorkerRefreshTelemetryEvent,
} from './session_refresh';

describe('SessionRefreshWorkerHandler', () => {
  it('recovers cleanly from transient delivery outage and deduplicates duplicate job deliveries', async () => {
    const ledger = new SessionRefreshReceiptLedger({ now: () => 1_700_000_000_000 });
    ledger.registerFamily({
      sessionFamilyId: 'fam-worker-1',
      subjectId: 'sub-9',
      initialHandle: 'worker-handle-0',
    });

    let shouldFail = true;
    const delivered: SessionRefreshReceipt[] = [];
    const events: WorkerRefreshTelemetryEvent[] = [];

    const worker = new SessionRefreshWorkerHandler({
      ledger,
      now: () => 1_700_000_000_000,
      onEvent: (ev) => events.push(ev),
      sink: {
        deliver(receipt) {
          if (shouldFail) {
            throw new Error('downstream sink temporarily unavailable');
          }
          delivered.push(receipt);
        },
      },
    });

    const job = {
      jobId: 'job-001',
      sessionFamilyId: 'fam-worker-1',
      subjectId: 'sub-9',
      currentHandle: 'worker-handle-0',
      idempotencyKey: 'idem-job-1',
      correlationId: 'trace-w1',
    };

    // Attempt 1: sink fails transiently -> 503 retryable, receipt already persisted idempotently
    const attempt1 = await worker.handle(job);
    expect(attempt1.status).toBe(503);
    expect(attempt1.retryable).toBe(true);
    expect(attempt1.delivered).toBe(false);
    expect(delivered).toHaveLength(0);

    // Attempt 2: sink healthy -> replays ledger receipt and delivers once
    shouldFail = false;
    const attempt2 = await worker.handle({ ...job, jobId: 'job-002' });
    expect(attempt2.status).toBe(200);
    expect(attempt2.code).toBe('DELIVERED');
    expect(attempt2.delivered).toBe(true);
    expect(attempt2.deliveryDeduplicated).toBe(false);
    expect(delivered).toHaveLength(1);
    expect(attempt2.receipt?.receiptId).toBe(attempt1.receipt?.receiptId);

    // Attempt 3: duplicate queue redelivery -> deduplicated, sink NOT invoked again
    const attempt3 = await worker.handle({ ...job, jobId: 'job-003' });
    expect(attempt3.status).toBe(200);
    expect(attempt3.code).toBe('DELIVERY_DEDUPLICATED');
    expect(attempt3.deliveryDeduplicated).toBe(true);
    expect(delivered).toHaveLength(1);

    const metrics = worker.getMetrics();
    expect(metrics).toEqual({
      processedJobs: 3,
      deliveredCount: 1,
      deduplicatedDeliveries: 1,
      deliveryFailures: 1,
      rejectedJobs: 0,
    });
    expect(events.map((e) => e.event)).toEqual([
      'worker.session_refresh.delivery_failed',
      'worker.session_refresh.delivered',
      'worker.session_refresh.delivery_deduplicated',
    ]);
  });
});
