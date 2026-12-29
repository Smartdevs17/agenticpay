import { describe, expect, it } from 'vitest';
import {
  SelfServePolicyBackendError,
  SelfServePolicyService,
  type SelfServePolicyBackendEvent,
} from './policy_evaluation';

const NOW = 1_800_000_000;

function makeService() {
  const logs: SelfServePolicyBackendEvent[] = [];
  const service = new SelfServePolicyService({
    cacheTtlSeconds: 60,
    onLog: (entry) => logs.push(entry),
  });
  return { service, logs };
}

const baseIntent = {
  paymentId: 'pay_100',
  amountMinor: '25000',
  currency: 'USD',
  destination: 'acct_merchant_1',
  createdAt: NOW,
};

const baseEscrow = {
  escrowId: 'esc_100',
  status: 'funded' as const,
  recipient: 'acct_merchant_1',
  amountMinor: '25000',
  currency: 'USD',
  deadline: NOW + 300,
};

describe('SelfServePolicyService', () => {
  it('falls back to tier defaults when a tenant has not saved a custom policy', () => {
    const { service, logs } = makeService();
    const res = service.evaluateForTenant({
      tenantId: 'tenant_new',
      intent: baseIntent,
      nowSeconds: NOW,
      tierFallback: 'starter',
      traceId: 'trace_1',
    });

    expect(res.allowed).toBe(true);
    expect(res.policySource).toBe('tier_default');
    expect(res.tier).toBe('starter');
    expect(res.cacheHit).toBe(false);
    expect(service.getAuditTrail('tenant_new')).toHaveLength(1);
    expect(logs.some((l) => l.event === 'self_serve_policy.evaluated' && l.allowed === true)).toBe(true);
  });

  it('persists validated custom tenant policies and enforces monotonic versioning', () => {
    const { service } = makeService();
    const saved = service.upsertTenantPolicy({
      tenantId: 'tenant_a',
      tier: 'growth',
      updatedAtSeconds: NOW,
      updatedBy: 'user_1',
      policy: {
        version: 1,
        rules: [
          { id: 'max_usd', kind: 'max_amount', amountMinor: '20000', currency: 'USD' },
          { id: 'dests', kind: 'allowed_destinations', destinations: ['acct_merchant_1'] },
        ],
      },
    });
    expect(saved.policy.version).toBe(1);

    // Reject same or lower version
    expect(() =>
      service.upsertTenantPolicy({
        tenantId: 'tenant_a',
        tier: 'growth',
        updatedAtSeconds: NOW + 1,
        updatedBy: 'user_1',
        policy: { version: 1, rules: [] },
      }),
    ).toThrow(SelfServePolicyBackendError);

    // Reject optimistic concurrency mismatch
    expect(() =>
      service.upsertTenantPolicy({
        tenantId: 'tenant_a',
        tier: 'growth',
        updatedAtSeconds: NOW + 2,
        updatedBy: 'user_1',
        expectedCurrentVersion: 99,
        policy: { version: 2, rules: [] },
      }),
    ).toThrow(/expected policy version/);

    // Evaluate against stored custom policy (25000 > 20000 => denied with remediation hint)
    const denied = service.evaluateForTenant({
      tenantId: 'tenant_a',
      intent: baseIntent,
      nowSeconds: NOW + 5,
    });
    expect(denied.allowed).toBe(false);
    expect(denied.policySource).toBe('tenant_custom');
    expect(denied.violations.map((v) => v.code)).toEqual(['AMOUNT_TOO_HIGH']);
    expect(denied.remediationHints[0]?.action).toBe('REDUCE_AMOUNT');
  });

  it('caches idempotent evaluations within TTL and invalidates on expiry or policy update', () => {
    const { service } = makeService();
    const first = service.evaluateForTenant({
      tenantId: 'tenant_cache',
      intent: baseIntent,
      nowSeconds: NOW,
      idempotencyKey: 'idem_1',
    });
    expect(first.cacheHit).toBe(false);

    const second = service.evaluateForTenant({
      tenantId: 'tenant_cache',
      intent: baseIntent,
      nowSeconds: NOW + 10,
      idempotencyKey: 'idem_1',
    });
    expect(second.cacheHit).toBe(true);
    expect(service.getMetricsSnapshot()['evaluation.cache_hit']).toBe(1);

    // Expired TTL => fresh evaluation
    const afterTtl = service.evaluateForTenant({
      tenantId: 'tenant_cache',
      intent: baseIntent,
      nowSeconds: NOW + 120,
      idempotencyKey: 'idem_1',
    });
    expect(afterTtl.cacheHit).toBe(false);

    // Updating tenant policy invalidates cache immediately
    service.upsertTenantPolicy({
      tenantId: 'tenant_cache',
      tier: 'starter',
      updatedAtSeconds: NOW + 121,
      updatedBy: 'admin',
      policy: {
        version: 2,
        rules: [{ id: 'strict_cap', kind: 'max_amount', amountMinor: '1000' }],
      },
    });
    const afterUpdate = service.evaluateForTenant({
      tenantId: 'tenant_cache',
      intent: baseIntent,
      nowSeconds: NOW + 122,
      idempotencyKey: 'idem_1',
    });
    expect(afterUpdate.cacheHit).toBe(false);
    expect(afterUpdate.allowed).toBe(false);
  });

  it('evaluates self-serve escrow flows combining tier baseline, tenant policy, and escrow binding', () => {
    const { service } = makeService();
    service.upsertTenantPolicy({
      tenantId: 'tenant_esc',
      tier: 'starter',
      updatedAtSeconds: NOW,
      updatedBy: 'user_2',
      policy: {
        version: 1,
        rules: [
          { id: 'only_trusted', kind: 'allowed_destinations', destinations: ['acct_trusted'] },
        ],
      },
    });

    const decision = service.evaluateEscrowForTenant({
      tenantId: 'tenant_esc',
      flowId: 'flow_esc_1',
      escrow: baseEscrow,
      intent: baseIntent,
      nowSeconds: NOW,
      dryRun: true,
    });

    expect(decision.releaseAllowed).toBe(false);
    expect(decision.customViolations.map((v) => v.code)).toEqual(['DESTINATION_NOT_ALLOWED']);
    expect(decision.remediationHints.map((h) => h.action)).toContain('ALLOWLIST_DESTINATION');
    expect(service.getAuditTrail('tenant_esc')[0]).toMatchObject({
      kind: 'escrow',
      allowed: false,
      dryRun: true,
    });
  });

  it('simulates a draft policy against sample intents and computes newlyBlocked / newlyAllowed diffs', () => {
    const { service } = makeService();
    service.upsertTenantPolicy({
      tenantId: 'tenant_sim',
      tier: 'starter',
      updatedAtSeconds: NOW,
      updatedBy: 'ops',
      policy: {
        version: 1,
        rules: [{ id: 'cap', kind: 'max_amount', amountMinor: '50000' }],
      },
    });

    const report = service.simulatePolicyDraft({
      tenantId: 'tenant_sim',
      nowSeconds: NOW,
      draftPolicy: {
        version: 2,
        rules: [{ id: 'cap', kind: 'max_amount', amountMinor: '30000' }],
      },
      sampleIntents: [
        { ...baseIntent, paymentId: 'pay_small', amountMinor: '10000' },
        { ...baseIntent, paymentId: 'pay_mid', amountMinor: '40000' },
        { ...baseIntent, paymentId: 'pay_big', amountMinor: '80000' },
      ],
    });

    expect(report).toMatchObject({
      tenantId: 'tenant_sim',
      baselineVersion: 1,
      draftVersion: 2,
      totalIntents: 3,
      wouldAllow: 1,
      wouldDeny: 2,
      newlyBlockedPaymentIds: ['pay_mid'],
      newlyAllowedPaymentIds: [],
      violationCountsByCode: { AMOUNT_TOO_HIGH: 2 },
    });
  });

  it('fails closed on malformed tenantId, policy, and intent', () => {
    const { service } = makeService();
    expect(() =>
      service.upsertTenantPolicy({
        tenantId: 'bad tenant',
        tier: 'starter',
        updatedAtSeconds: NOW,
        updatedBy: 'u',
        policy: { version: 1, rules: [] },
      }),
    ).toThrow(SelfServePolicyBackendError);

    expect(() =>
      service.upsertTenantPolicy({
        tenantId: 'tenant_x',
        tier: 'starter',
        updatedAtSeconds: NOW,
        updatedBy: 'u',
        policy: { version: 1, rules: [{ id: 'bad', kind: 'nope' }] },
      }),
    ).toThrow(SelfServePolicyBackendError);

    expect(() =>
      service.evaluateForTenant({
        tenantId: 'tenant_x',
        intent: { ...baseIntent, currency: 'invalid' },
        nowSeconds: NOW,
      }),
    ).toThrow(SelfServePolicyBackendError);
  });
});
