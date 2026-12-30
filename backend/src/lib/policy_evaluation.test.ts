import { describe, expect, it } from 'vitest';
import {
  InMemorySelfServePolicyStore,
  PolicyEvaluationError,
  SelfServePolicyError,
  SelfServePolicyEvaluator,
  createConsoleSelfServePolicyLogger,
  createInMemorySelfServePolicyTracer,
  createSelfServePolicyMetrics,
  type SelfServePolicyLogEvent,
  type SelfServeTenantPolicy,
} from './policy_evaluation.js';

const BASE_TIME = 1_800_000_000;

function makePolicy(overrides: Partial<SelfServeTenantPolicy> = {}): SelfServeTenantPolicy {
  return {
    tenantId: 'ten_selfserve_1',
    tier: 'starter',
    enabled: true,
    verifiedDestinations: ['G_DEST_VERIFIED'],
    allowedFlows: ['checkout', 'escrow_release', 'payout'],
    updatedAt: BASE_TIME - 60,
    policy: {
      version: 1,
      rules: [
        { id: 'cap', kind: 'max_amount', amountMinor: '400000', currency: 'USD' },
        { id: 'curr', kind: 'allowed_currencies', currencies: ['USD', 'EUR'] },
        { id: 'vel', kind: 'velocity', maxCount: 2, windowSeconds: 60 },
      ],
    },
    ...overrides,
  };
}

describe('backend/src/lib/policy_evaluation — SelfServePolicyEvaluator', () => {
  it('evaluates self-serve flows end-to-end with rolling history, audit trail, logs, metrics, and traces', () => {
    let clockSec = BASE_TIME;
    let clockMs = BASE_TIME * 1000;
    const logs: SelfServePolicyLogEvent[] = [];
    const metrics = createSelfServePolicyMetrics();
    const tracer = createInMemorySelfServePolicyTracer();

    const evaluator = new SelfServePolicyEvaluator({
      store: new InMemorySelfServePolicyStore(),
      logger: { log: (ev) => logs.push(ev) },
      metrics,
      tracer,
      nowSeconds: () => clockSec,
      nowMs: () => {
        clockMs += 5;
        return clockMs;
      },
    });

    evaluator.upsertTenantPolicy(makePolicy(), 'owner@merchant.test');

    // 1st payment: allowed and recorded in rolling history
    const d1 = evaluator.evaluate({
      tenantId: 'ten_selfserve_1',
      requestId: 'req_1',
      flow: 'checkout',
      intent: {
        paymentId: 'pay_1',
        amountMinor: '100000',
        currency: 'USD',
        destination: 'G_DEST_VERIFIED',
        createdAt: clockSec,
      },
    });
    expect(d1.outcome).toBe('allow');
    expect(d1.dailyUsage.countBefore).toBe(0);

    // 2nd payment: above starter review threshold (250k) -> require_review (does not count toward allowed history)
    clockSec += 5;
    const d2 = evaluator.evaluate({
      tenantId: 'ten_selfserve_1',
      requestId: 'req_2',
      flow: 'payout',
      intent: {
        paymentId: 'pay_2',
        amountMinor: '300000',
        currency: 'USD',
        destination: 'G_DEST_VERIFIED',
        createdAt: clockSec,
      },
    });
    expect(d2.outcome).toBe('require_review');
    expect(d2.dailyUsage.countBefore).toBe(1);

    // 3rd payment: 2nd allowed payment within 60s velocity window (still allowed since maxCount=2)
    clockSec += 5;
    const d3 = evaluator.evaluate({
      tenantId: 'ten_selfserve_1',
      requestId: 'req_3',
      flow: 'checkout',
      intent: {
        paymentId: 'pay_3',
        amountMinor: '50000',
        currency: 'USD',
        destination: 'G_DEST_VERIFIED',
        createdAt: clockSec,
      },
    });
    expect(d3.outcome).toBe('allow');

    // 4th payment: 3rd attempt in 60s -> velocity rule denies!
    clockSec += 5;
    const d4 = evaluator.evaluate({
      tenantId: 'ten_selfserve_1',
      requestId: 'req_4',
      flow: 'checkout',
      intent: {
        paymentId: 'pay_4',
        amountMinor: '50000',
        currency: 'USD',
        destination: 'G_DEST_VERIFIED',
        createdAt: clockSec,
      },
    });
    expect(d4.outcome).toBe('deny');
    expect(d4.policyViolations.map((v) => v.code)).toContain('VELOCITY_EXCEEDED');

    // Verify audit trail, metrics, logs, and traces
    const audit = evaluator.getAuditTrail('ten_selfserve_1');
    expect(audit).toHaveLength(4);
    expect(audit.map((a) => a.decision.outcome)).toEqual([
      'allow',
      'require_review',
      'allow',
      'deny',
    ]);

    const snap = evaluator.getMetricsSnapshot();
    expect(snap.evaluationsTotal).toBe(4);
    expect(snap.allowedTotal).toBe(2);
    expect(snap.reviewRequiredTotal).toBe(1);
    expect(snap.deniedTotal).toBe(1);
    expect(snap.policyUpdatesTotal).toBe(1);
    expect(snap.byViolationCode.VELOCITY_EXCEEDED).toBe(1);
    expect(snap.latency.totalDurationMs).toBeGreaterThan(0);

    expect(logs.map((l) => l.event)).toEqual([
      'self_serve_policy.updated',
      'self_serve_policy.evaluated',
      'self_serve_policy.review_required',
      'self_serve_policy.evaluated',
      'self_serve_policy.denied',
    ]);

    const spans = evaluator.getTraces();
    expect(spans).toHaveLength(4);
    expect(spans.every((s) => s.status === 'ok')).toBe(true);
  });

  it('fails closed when tenant policy is missing and records error metrics + trace span', () => {
    const logs: SelfServePolicyLogEvent[] = [];
    const evaluator = new SelfServePolicyEvaluator({
      logger: { log: (ev) => logs.push(ev) },
      nowSeconds: () => BASE_TIME,
    });

    expect(() =>
      evaluator.evaluate({
        tenantId: 'ten_missing',
        requestId: 'req_missing',
        flow: 'checkout',
        intent: {
          paymentId: 'pay_missing',
          amountMinor: '1000',
          currency: 'USD',
          destination: 'G_DEST',
          createdAt: BASE_TIME,
        },
      }),
    ).toThrow(SelfServePolicyError);

    expect(evaluator.getMetricsSnapshot().errorTotal).toBe(1);
    expect(logs[0]?.event).toBe('self_serve_policy.error');
    expect(logs[0]?.errorCode).toBe('TENANT_POLICY_NOT_FOUND');
    expect(evaluator.getTraces()[0]?.status).toBe('error');
  });

  it('supports dry-run evaluation and draft preview without mutating history or audit trail', () => {
    const evaluator = new SelfServePolicyEvaluator({
      logger: createConsoleSelfServePolicyLogger(() => {}),
      nowSeconds: () => BASE_TIME,
    });

    evaluator.upsertTenantPolicy(makePolicy());

    const dry = evaluator.evaluate({
      tenantId: 'ten_selfserve_1',
      requestId: 'req_dry',
      flow: 'checkout',
      dryRun: true,
      intent: {
        paymentId: 'pay_dry',
        amountMinor: '100000',
        currency: 'USD',
        destination: 'G_DEST_VERIFIED',
        createdAt: BASE_TIME,
      },
    });
    expect(dry.outcome).toBe('allow');
    expect(dry.dryRun).toBe(true);
    expect(evaluator.getAuditTrail('ten_selfserve_1')).toHaveLength(0);
    expect(evaluator.getMetricsSnapshot().dryRunTotal).toBe(1);

    // Preview a stricter draft policy without persisting it
    const draft: SelfServeTenantPolicy = {
      ...makePolicy(),
      policy: {
        version: 2,
        rules: [{ id: 'strict_cap', kind: 'max_amount', amountMinor: '50000', currency: 'USD' }],
      },
    };
    const preview = evaluator.previewDraftPolicy(draft, [
      {
        requestId: 'sim_1',
        flow: 'checkout',
        nowSeconds: BASE_TIME,
        intent: {
          paymentId: 'pay_sim_1',
          amountMinor: '40000',
          currency: 'USD',
          destination: 'G_DEST_VERIFIED',
          createdAt: BASE_TIME,
        },
      },
      {
        requestId: 'sim_2',
        flow: 'checkout',
        nowSeconds: BASE_TIME,
        intent: {
          paymentId: 'pay_sim_2',
          amountMinor: '80000',
          currency: 'USD',
          destination: 'G_DEST_VERIFIED',
          createdAt: BASE_TIME,
        },
      },
    ]);
    expect(preview.allowed).toBe(1);
    expect(preview.denied).toBe(1);
    expect(evaluator.getTenantPolicy('ten_selfserve_1')?.policy.version).toBe(1);
    expect(evaluator.getMetricsSnapshot().previewsTotal).toBe(1);
  });

  it('enforces monotonic policy versions and supports suspend/resume lifecycle', () => {
    const evaluator = new SelfServePolicyEvaluator({
      logger: createConsoleSelfServePolicyLogger(() => {}),
      nowSeconds: () => BASE_TIME,
    });

    evaluator.upsertTenantPolicy(makePolicy({ policy: { version: 3, rules: [] } }));
    expect(() =>
      evaluator.upsertTenantPolicy(makePolicy({ policy: { version: 2, rules: [] } })),
    ).toThrow(/cannot be lower than active version 3/);

    evaluator.suspendTenant('ten_selfserve_1', 'RISK_HOLD');
    const denied = evaluator.evaluate({
      tenantId: 'ten_selfserve_1',
      requestId: 'req_susp',
      flow: 'checkout',
      intent: {
        paymentId: 'pay_susp',
        amountMinor: '1000',
        currency: 'USD',
        destination: 'G_DEST_VERIFIED',
        createdAt: BASE_TIME,
      },
    });
    expect(denied.outcome).toBe('deny');
    expect(denied.guardrailViolations.map((v) => v.code)).toContain('TENANT_SUSPENDED');

    evaluator.resumeTenant('ten_selfserve_1');
    const allowed = evaluator.evaluate({
      tenantId: 'ten_selfserve_1',
      requestId: 'req_resumed',
      flow: 'checkout',
      intent: {
        paymentId: 'pay_resumed',
        amountMinor: '1000',
        currency: 'USD',
        destination: 'G_DEST_VERIFIED',
        createdAt: BASE_TIME,
      },
    });
    expect(allowed.outcome).toBe('allow');
  });

  it('isolates broken observability sinks and rethrows malformed intent errors', () => {
    const evaluator = new SelfServePolicyEvaluator({
      logger: createConsoleSelfServePolicyLogger(() => {
        throw new Error('sink offline');
      }),
      nowSeconds: () => BASE_TIME,
    });

    evaluator.upsertTenantPolicy(makePolicy());

    const ok = evaluator.evaluate({
      tenantId: 'ten_selfserve_1',
      requestId: 'req_sink',
      flow: 'checkout',
      intent: {
        paymentId: 'pay_sink',
        amountMinor: '1000',
        currency: 'USD',
        destination: 'G_DEST_VERIFIED',
        createdAt: BASE_TIME,
      },
    });
    expect(ok.outcome).toBe('allow');

    expect(() =>
      evaluator.evaluate({
        tenantId: 'ten_selfserve_1',
        requestId: 'req_malformed',
        flow: 'checkout',
        intent: {
          paymentId: 'pay_malformed',
          amountMinor: 'not_a_number',
          currency: 'USD',
          destination: 'G_DEST_VERIFIED',
          createdAt: BASE_TIME,
        },
      }),
    ).toThrow(PolicyEvaluationError);
    expect(evaluator.getMetricsSnapshot().errorTotal).toBe(1);
  });
});
