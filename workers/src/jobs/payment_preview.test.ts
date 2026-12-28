import { describe, expect, it, vi } from 'vitest';
import {
  createPaymentPreview,
  parsePaymentPreviewPolicy,
  type PaymentPreview,
} from '../../../packages/plan-dsl/payment_preview';
import {
  runPaymentPreviewReviewSweep,
  type PendingPreviewsPage,
} from './payment_preview';

const T = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

const POLICY = parsePaymentPreviewPolicy(
  'tenant-a',
  `
  rule high_value when amount>=100000 -> require_review reviewers=2 sla=2h
  default -> auto_approve
`,
);

async function makePendingPreview(
  id: string,
  createdAt = T,
  expiresAt = createdAt + 6 * HOUR,
): Promise<PaymentPreview> {
  return createPaymentPreview(POLICY, {
    previewId: id,
    tenantId: 'tenant-a',
    currency: 'USD',
    subtotalMinor: 150_000,
    feeMinor: 500,
    taxMinor: 0,
    recipientId: 'acct_1',
    channel: 'wire',
    crossBorder: true,
    riskScore: 40,
    createdAt,
    expiresAt,
  });
}

function memoryKv() {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

describe('payment preview HITL review sweep worker job', () => {
  it('flags approaching SLA, deduplicates SLA breaches via KV, and expires overdue previews', async () => {
    const approaching = await makePendingPreview('prev_warn', T);
    const breached = await makePendingPreview('prev_breach', T - 3 * HOUR, T + 3 * HOUR);
    const overdue = await makePendingPreview('prev_expired', T - 7 * HOUR, T - 1 * HOUR);

    const kv = memoryKv();
    const expirePreview = vi.fn(async () => {});
    const onLog = vi.fn();
    const onMetric = vi.fn();

    const first = await runPaymentPreviewReviewSweep({
      now: T + 2 * HOUR - 10 * MIN, // 10 min before approaching's 2h SLA
      kv,
      expirePreview,
      hooks: { onLog, onMetric },
      fetchPendingPage: async () => ({
        previews: [approaching, breached, overdue],
        nextCursor: null,
      }),
    });

    expect(first.scanned).toBe(3);
    expect(first.escalatedCount).toBe(1);
    expect(first.expiredCount).toBe(1);
    expect(first.tamperedCount).toBe(0);
    expect(first.failedExpirations).toEqual([]);
    expect(first.findings.map((f) => [f.previewId, f.kind])).toEqual([
      ['prev_warn', 'sla_approaching'],
      ['prev_breach', 'sla_breached'],
      ['prev_expired', 'expired'],
    ]);
    expect(expirePreview).toHaveBeenCalledWith('prev_expired', 'tenant-a', 'preview_expired');
    expect(onLog).toHaveBeenCalledWith(
      'payment_preview.review_sweep',
      expect.objectContaining({ scanned: 3, expiredCount: 1, escalatedCount: 1 }),
    );
    expect(onMetric).toHaveBeenCalledWith('payment_preview.sweep.escalated', 1);

    // Second sweep should NOT re-escalate `prev_breach`
    const second = await runPaymentPreviewReviewSweep({
      now: T + 2 * HOUR - 5 * MIN,
      kv,
      expirePreview,
      fetchPendingPage: async () => ({
        previews: [breached],
        nextCursor: null,
      }),
    });
    expect(second.escalatedCount).toBe(0);
    expect(second.findings).toEqual([]);
  });

  it('detects tampered preview digests and does not auto-expire them', async () => {
    const valid = await makePendingPreview('prev_tampered', T - 10 * HOUR, T - 1 * HOUR);
    const tampered: PaymentPreview = {
      ...valid,
      totalMinor: valid.totalMinor + 999_999,
    };

    const kv = memoryKv();
    const expirePreview = vi.fn(async () => {});

    const result = await runPaymentPreviewReviewSweep({
      now: T,
      kv,
      expirePreview,
      fetchPendingPage: async () => ({ previews: [tampered], nextCursor: null }),
    });

    expect(result.tamperedCount).toBe(1);
    expect(result.expiredCount).toBe(0);
    expect(expirePreview).not.toHaveBeenCalled();
    expect(result.findings[0]).toMatchObject({
      kind: 'digest_tampered',
      severity: 'critical',
      previewId: 'prev_tampered',
    });
  });

  it('paginates across multiple pages and tolerates partial expiration failures', async () => {
    const p1 = await makePendingPreview('prev_p1', T - 8 * HOUR, T - 2 * HOUR);
    const p2 = await makePendingPreview('prev_p2', T - 8 * HOUR, T - 2 * HOUR);

    const pages: Record<string, PendingPreviewsPage> = {
      initial: { previews: [p1], nextCursor: 'c2' },
      c2: { previews: [p2], nextCursor: null },
    };

    const expirePreview = vi.fn(async (id: string) => {
      if (id === 'prev_p1') throw new Error('backend 503');
    });

    const result = await runPaymentPreviewReviewSweep({
      now: T,
      kv: memoryKv(),
      expirePreview,
      fetchPendingPage: async (cursor) => pages[cursor ?? 'initial']!,
    });

    expect(result.scanned).toBe(2);
    expect(result.expiredCount).toBe(1);
    expect(result.failedExpirations).toEqual(['prev_p1']);
    expect(result.truncated).toBe(false);
  });
});
