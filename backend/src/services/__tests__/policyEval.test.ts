import { describe, expect, it } from 'vitest';
import {
  PolicyConfigError,
  createPolicyEvaluator,
  type PolicyEvaluationInput,
  type PolicySet,
} from '../policyEval.js';

const baseInput = (overrides: Partial<PolicyEvaluationInput> = {}): PolicyEvaluationInput => ({
  requestId: 'req-101',
  subject: {
    id: 'agent:alpha',
    tenantId: 'tenant:acme',
    roles: ['operator'],
    scopes: ['payments:write', 'payouts:read'],
  },
  action: 'payments:create',
  resource: {
    type: 'payment_intent',
    id: 'pi_42',
    tenantId: 'tenant:acme',
    ownerId: 'agent:alpha',
    sensitivity: 'confidential',
  },
  environment: {
    region: 'US',
    amountMinor: 50_000,
    currency: 'USDC',
    mfaVerified: false,
    quotaRemaining: 10,
    featureFlags: { 'agent-autopay': true },
    timestampIso: '2026-12-24T14:30:00.000Z',
  },
  ...overrides,
});

describe('policyEval - Policy Decision Point (#1628)', () => {
  it('validates PolicySet structure upfront and rejects duplicate or invalid rules', () => {
    expect(() =>
      createPolicyEvaluator({
        id: '',
        version: '1.0.0',
        algorithm: 'deny-overrides',
        rules: [],
      })
    ).toThrow(PolicyConfigError);

    expect(() =>
      createPolicyEvaluator({
        id: 'dup-set',
        version: '1.0.0',
        algorithm: 'deny-overrides',
        rules: [
          {
            id: 'r1',
            effect: 'permit',
            actions: ['*'],
            resourceTypes: ['*'],
            reasonCode: 'ALLOW_ALL',
          },
          {
            id: 'r1',
            effect: 'deny',
            actions: ['*'],
            resourceTypes: ['*'],
            reasonCode: 'DUP',
          },
        ],
      })
    ).toThrow(/Duplicate PolicyRule\.id/);
  });

  it('permits matching tenant operator within spend cap, region, flag, quota, and UTC window', () => {
    const metrics: string[] = [];
    const logs: string[] = [];
    const policySet: PolicySet = {
      id: 'agent-payments',
      version: '1.2.0',
      algorithm: 'deny-overrides',
      rules: [
        {
          id: 'permit-autopay',
          effect: 'permit',
          actions: ['payments:*'],
          resourceTypes: ['payment_intent'],
          conditions: {
            rolesAny: ['operator', 'admin'],
            scopesAll: ['payments:write'],
            requireSameTenant: true,
            requireOwnerOrRoles: ['admin'],
            allowedRegions: ['US', 'CA'],
            maxAmountMinor: 100_000,
            requireMfaAboveMinor: 75_000,
            requiredFeatureFlag: 'agent-autopay',
            minQuotaRemaining: 1,
            activeWindowUtcHours: [8, 20],
          },
          reasonCode: 'AUTOPAY_APPROVED',
          obligations: [{ id: 'audit-1', type: 'audit_log' }],
        },
      ],
    };

    const evaluator = createPolicyEvaluator(policySet, {
      metrics: { increment: (name) => metrics.push(name) },
      logger: { info: (msg) => logs.push(msg) },
    });

    const decision = evaluator.evaluate(baseInput());
    expect(decision.allowed).toBe(true);
    expect(decision.effect).toBe('permit');
    expect(decision.decidingRuleId).toBe('permit-autopay');
    expect(decision.reasonCodes).toEqual(['AUTOPAY_APPROVED']);
    expect(decision.obligations).toHaveLength(1);
    expect(metrics).toContain('policy.eval.total');
    expect(logs).toContain('policy.decision.evaluated');
  });

  it('enforces deny-overrides, permit-overrides, and first-applicable combining algorithms', () => {
    const rules: PolicySet['rules'] = [
      {
        id: 'low-priority-permit',
        priority: 10,
        effect: 'permit',
        actions: ['payments:create'],
        resourceTypes: ['payment_intent'],
        reasonCode: 'BASE_PERMIT',
      },
      {
        id: 'high-priority-deny',
        priority: 50,
        effect: 'deny',
        actions: ['payments:create'],
        resourceTypes: ['payment_intent'],
        conditions: { blockedRegions: ['OFAC'] },
        reasonCode: 'BLOCKED_JURISDICTION',
      },
    ];

    const sanctionedInput = baseInput({
      environment: { ...baseInput().environment, region: 'OFAC' },
    });

    const denyOverrides = createPolicyEvaluator({
      id: 'p1',
      version: '1',
      algorithm: 'deny-overrides',
      rules,
    });
    expect(denyOverrides.evaluate(sanctionedInput).effect).toBe('deny');
    expect(denyOverrides.evaluate(sanctionedInput).reasonCodes).toEqual(['BLOCKED_JURISDICTION']);

    const permitOverrides = denyOverrides.withPolicySet({
      id: 'p1',
      version: '2',
      algorithm: 'permit-overrides',
      rules,
    });
    expect(permitOverrides.evaluate(sanctionedInput).effect).toBe('permit');

    const firstApplicable = denyOverrides.withPolicySet({
      id: 'p1',
      version: '3',
      algorithm: 'first-applicable',
      rules,
    });
    expect(firstApplicable.evaluate(sanctionedInput).decidingRuleId).toBe('high-priority-deny');
  });

  it('returns indeterminate when a custom predicate throws or input is malformed', () => {
    const evaluator = createPolicyEvaluator({
      id: 'faulty',
      version: '1.0.0',
      algorithm: 'deny-overrides',
      rules: [
        {
          id: 'exploding-rule',
          effect: 'permit',
          actions: ['*'],
          resourceTypes: ['*'],
          conditions: {
            predicate: () => {
              throw new Error('corrupt attribute payload');
            },
          },
          reasonCode: 'NEVER',
        },
      ],
    });

    const decision = evaluator.evaluate(baseInput());
    expect(decision.effect).toBe('indeterminate');
    expect(decision.allowed).toBe(false);
    expect(decision.errorMessage).toMatch(/corrupt attribute payload/);
  });
});
