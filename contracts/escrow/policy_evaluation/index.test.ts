import { describe, expect, it } from 'vitest';
import {
  MAX_SELF_SERVE_BATCH_SIZE,
  SELF_SERVE_TIERS,
  SelfServePolicyEvaluationError,
  buildRemediationHints,
  buildSelfServeTierPolicy,
  createSelfServeEscrowTelemetry,
  evaluateSelfServeEscrowBatch,
  evaluateSelfServeEscrowFlow,
  type SelfServeEscrowRequest,
} from './index';

const NOW = 1_800_000_000;

function makeRequest(overrides: Partial<SelfServeEscrowRequest> = {}): SelfServeEscrowRequest {
  return {
    tenantId: 'tenant_acme',
    flowId: 'flow_001',
    tier: 'starter',
    nowSeconds: NOW,
    traceId: 'trace_abc123',
    escrow: {
      escrowId: 'esc_001',
      status: 'funded',
      recipient: 'acct_vendor_1',
      amountMinor: '50000',
      currency: 'USD',
      deadline: NOW + 300,
    },
    intent: {
      paymentId: 'pay_001',
      amountMinor: '50000',
      currency: 'USD',
      destination: 'acct_vendor_1',
      createdAt: NOW,
    },
    ...overrides,
  };
}

describe('buildSelfServeTierPolicy', () => {
  it('builds valid baseline policies for every self-serve tier', () => {
    for (const tier of SELF_SERVE_TIERS) {
      const doc = buildSelfServeTierPolicy({ tier, version: 2 });
      expect(doc.version).toBe(2);
      expect(doc.rules.length).toBe(4);
      expect(doc.rules.every((r) => r.id.startsWith(`tier.${tier}.`))).toBe(true);
    }
  });

  it('includes optional allowedDestinations and customRules', () => {
    const doc = buildSelfServeTierPolicy({
      tier: 'growth',
      allowedDestinations: ['acct_a', 'acct_b'],
      customRules: [{ id: 'custom.window', kind: 'time_window', notBefore: NOW - 10, notAfter: NOW + 10 }],
    });
    expect(doc.rules.map((r) => r.id)).toContain('tier.growth.allowed_destinations');
    expect(doc.rules.map((r) => r.id)).toContain('custom.window');
  });

  it('fails closed on invalid tier or duplicated rule ids', () => {
    expect(() =>
      buildSelfServeTierPolicy({ tier: 'unknown' as never }),
    ).toThrow(SelfServePolicyEvaluationError);

    expect(() =>
      buildSelfServeTierPolicy({
        tier: 'sandbox',
        customRules: [{ id: 'tier.sandbox.max_amount', kind: 'min_amount', amountMinor: '10' }],
      }),
    ).toThrow(/duplicated/);
  });
});

describe('evaluateSelfServeEscrowFlow', () => {
  it('allows a compliant self-serve escrow release and emits structured telemetry', () => {
    const logs: string[] = [];
    const telemetry = createSelfServeEscrowTelemetry((line) => logs.push(line));
    const decision = evaluateSelfServeEscrowFlow(makeRequest(), { telemetry });

    expect(decision.releaseAllowed).toBe(true);
    expect(decision.allowed).toBe(true);
    expect(decision.violations).toEqual([]);
    expect(decision.remediationHints).toEqual([]);
    expect(decision.tenantId).toBe('tenant_acme');
    expect(decision.flowId).toBe('flow_001');
    expect(decision.dryRun).toBe(false);
    expect(decision.traceId).toBe('trace_abc123');
    expect(telemetry.snapshot()).toEqual({ 'self_serve_escrow_policy.allowed': 1 });
    expect(JSON.parse(logs[0])).toMatchObject({
      service: 'self-serve-escrow-policy',
      event: 'self_serve_escrow_policy.allowed',
      tenantId: 'tenant_acme',
      flowId: 'flow_001',
      traceId: 'trace_abc123',
    });
  });

  it('combines escrow binding, tier baseline, and tenant custom policy violations with remediation hints', () => {
    const telemetry = createSelfServeEscrowTelemetry(() => {});
    const req = makeRequest({
      tier: 'sandbox',
      dryRun: true,
      escrow: {
        escrowId: 'esc_002',
        status: 'pending',
        recipient: 'acct_vendor_1',
        amountMinor: '50000',
        currency: 'JPY',
        deadline: NOW - 10,
      },
      intent: {
        paymentId: 'pay_002',
        amountMinor: '50000',
        currency: 'JPY',
        destination: 'acct_vendor_2',
        createdAt: NOW,
      },
      customPolicy: {
        version: 4,
        rules: [
          { id: 'tenant.dest', kind: 'allowed_destinations', destinations: ['acct_vendor_1'] },
        ],
      },
    });

    const decision = evaluateSelfServeEscrowFlow(req, { telemetry });
    expect(decision.releaseAllowed).toBe(false);
    expect(decision.dryRun).toBe(true);
    expect(decision.evaluatedCustomPolicyVersion).toBe(4);
    expect(decision.bindingViolations.map((v) => v.code)).toEqual([
      'ESCROW_NOT_RELEASABLE',
      'ESCROW_EXPIRED',
      'RECIPIENT_MISMATCH',
    ]);
    expect(decision.tierViolations.map((v) => v.code)).toEqual([
      'AMOUNT_TOO_HIGH',
      'CURRENCY_NOT_ALLOWED',
    ]);
    expect(decision.customViolations.map((v) => v.code)).toEqual(['DESTINATION_NOT_ALLOWED']);

    const actions = decision.remediationHints.map((h) => h.action);
    expect(actions).toContain('FUND_OR_CHECK_ESCROW_STATUS');
    expect(actions).toContain('RENEW_ESCROW');
    expect(actions).toContain('FIX_ESCROW_BINDING');
    expect(actions).toContain('UPGRADE_TIER');
    expect(actions).toContain('USE_ALLOWED_CURRENCY');
    expect(actions).toContain('ALLOWLIST_DESTINATION');
    expect(telemetry.snapshot()).toEqual({ 'self_serve_escrow_policy.denied': 1 });
  });

  it('recommends REDUCE_AMOUNT instead of UPGRADE_TIER on enterprise tier caps', () => {
    const hints = buildRemediationHints(
      [{ ruleId: 'tier.enterprise.max_amount', code: 'AMOUNT_TOO_HIGH', message: 'exceeds cap' }],
      'enterprise',
    );
    expect(hints[0]?.action).toBe('REDUCE_AMOUNT');
  });

  it('fails closed on malformed tenantId, flowId, escrow, or custom policy', () => {
    const telemetry = createSelfServeEscrowTelemetry(() => {});
    expect(() =>
      evaluateSelfServeEscrowFlow(makeRequest({ tenantId: 'bad tenant!' }), { telemetry }),
    ).toThrow(SelfServePolicyEvaluationError);

    expect(() =>
      evaluateSelfServeEscrowFlow(makeRequest({ flowId: '' }), { telemetry }),
    ).toThrow(SelfServePolicyEvaluationError);

    expect(() =>
      evaluateSelfServeEscrowFlow(
        makeRequest({ customPolicy: { version: 0, rules: [] } }),
        { telemetry },
      ),
    ).toThrow(SelfServePolicyEvaluationError);

    const snap = telemetry.snapshot();
    expect(snap['self_serve_escrow_policy.invalid.invalid_tenant_id']).toBe(1);
    expect(snap['self_serve_escrow_policy.invalid.invalid_flow_id']).toBe(1);
    expect(snap['self_serve_escrow_policy.invalid.invalid_custom_policy']).toBe(1);
  });

  it('never fails evaluation if the telemetry sink throws', () => {
    const brokenTelemetry = createSelfServeEscrowTelemetry(() => {
      throw new Error('sink unavailable');
    });
    const decision = evaluateSelfServeEscrowFlow(makeRequest(), { telemetry: brokenTelemetry });
    expect(decision.releaseAllowed).toBe(true);
  });
});

describe('evaluateSelfServeEscrowBatch', () => {
  it('isolates malformed items while evaluating valid allowed and denied items', () => {
    const telemetry = createSelfServeEscrowTelemetry(() => {});
    const batch = evaluateSelfServeEscrowBatch(
      [
        makeRequest({ flowId: 'flow_ok' }),
        makeRequest({
          flowId: 'flow_denied',
          tier: 'sandbox',
          escrow: { ...makeRequest().escrow, amountMinor: '999999' },
          intent: { ...makeRequest().intent, amountMinor: '999999' },
        }),
        makeRequest({ flowId: 'flow_bad_tenant', tenantId: 'invalid space' }),
      ],
      { telemetry },
    );

    expect(batch.total).toBe(3);
    expect(batch.allowed).toBe(1);
    expect(batch.denied).toBe(1);
    expect(batch.invalid).toBe(1);
    expect(batch.results[0]).toMatchObject({ index: 0, flowId: 'flow_ok', ok: true });
    expect(batch.results[1]?.decision?.releaseAllowed).toBe(false);
    expect(batch.results[2]).toMatchObject({
      index: 2,
      flowId: 'flow_bad_tenant',
      ok: false,
      error: { code: 'INVALID_TENANT_ID' },
    });
    expect(telemetry.snapshot()['self_serve_escrow_policy.batch_completed']).toBe(1);
  });

  it('rejects batches exceeding MAX_SELF_SERVE_BATCH_SIZE', () => {
    const oversized = Array.from({ length: MAX_SELF_SERVE_BATCH_SIZE + 1 }, (_, i) =>
      makeRequest({ flowId: `flow_${i}` }),
    );
    expect(() => evaluateSelfServeEscrowBatch(oversized)).toThrow(SelfServePolicyEvaluationError);
  });
});
