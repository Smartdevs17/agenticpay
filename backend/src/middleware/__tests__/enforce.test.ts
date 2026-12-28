import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../errorHandler.js';
import {
  POLICY_DECISION_HEADER,
  POLICY_DRY_RUN_HEADER,
  POLICY_REASON_HEADER,
  POLICY_VERSION_HEADER,
  enforcePolicy,
  extractSubjectFromRequest,
  type PolicyAuditEvent,
} from '../enforce.js';
import { createPolicyEvaluator, type PolicySet } from '../../services/policyEval.js';

function createMockReqRes(overrides: Partial<Request> = {}) {
  const headers: Record<string, string> = {};
  const req = {
    method: 'POST',
    baseUrl: '/api/v1',
    path: '/payouts',
    ip: '127.0.0.1',
    params: { id: 'po_99' },
    body: { amountMinor: 25_000, currency: 'USDC' },
    headers: {
      'x-request-id': 'req-enf-1',
      'x-user-id': 'user:alice',
      'x-tenant-id': 'tenant:acme',
      'x-user-roles': 'operator,finance',
      'x-user-scopes': 'payouts:write',
      'x-region': 'US',
      'x-quota-remaining': '25',
    },
    ...overrides,
  } as unknown as Request;

  const res = {
    locals: {} as Record<string, unknown>,
    setHeader: vi.fn((k: string, v: string) => {
      headers[k.toLowerCase()] = String(v);
    }),
  } as unknown as Response;

  return { req, res, headers };
}

const payoutPolicy: PolicySet = {
  id: 'payout-guard',
  version: '2026.12',
  algorithm: 'deny-overrides',
  rules: [
    {
      id: 'deny-sanctioned-region',
      priority: 100,
      effect: 'deny',
      actions: ['payouts:*'],
      resourceTypes: ['payout'],
      conditions: { blockedRegions: ['KP', 'IR'] },
      reasonCode: 'REGION_SANCTIONED',
    },
    {
      id: 'permit-tenant-payout',
      priority: 10,
      effect: 'permit',
      actions: ['payouts:*'],
      resourceTypes: ['payout'],
      conditions: {
        rolesAny: ['finance'],
        scopesAll: ['payouts:write'],
        requireSameTenant: true,
        maxAmountMinor: 100_000,
      },
      reasonCode: 'FINANCE_TENANT_PERMIT',
      obligations: [
        { id: 'obl-audit', type: 'audit_log' },
        {
          id: 'obl-rate',
          type: 'rate_limit_header',
          params: { header: 'x-policy-rate-tier', value: 'priority' },
        },
        {
          id: 'obl-redact',
          type: 'redact_fields',
          params: { fields: ['bankAccountNumber', 'taxId'] },
        },
      ],
    },
  ],
};

describe('enforcePolicy - Express Policy Enforcement Point (#1628)', () => {
  it('extracts canonical subject from headers and permits valid request while running obligations', async () => {
    const auditEvents: PolicyAuditEvent[] = [];
    const evaluator = createPolicyEvaluator(payoutPolicy);
    const mw = enforcePolicy(evaluator, {
      action: 'payouts:create',
      resource: (req) => ({
        type: 'payout',
        id: typeof req.params.id === 'string' ? req.params.id : undefined,
        tenantId: 'tenant:acme',
      }),
      onAuditEvent: (ev) => {
        auditEvents.push(ev);
      },
    });

    const { req, res, headers } = createMockReqRes();
    const next = vi.fn() as unknown as NextFunction;

    await mw(req, res, next);

    expect(next).toHaveBeenCalledWith();
    expect(headers[POLICY_DECISION_HEADER]).toBe('permit');
    expect(headers[POLICY_VERSION_HEADER]).toBe('2026.12');
    expect(headers[POLICY_REASON_HEADER]).toBe('FINANCE_TENANT_PERMIT');
    expect(headers['x-policy-rate-tier']).toBe('priority');
    expect(res.locals.redactedFields).toEqual(['bankAccountNumber', 'taxId']);
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0].subjectId).toBe('user:alice');
  });

  it('denies cross-tenant or sanctioned-region requests with 403 AppError in enforce mode', async () => {
    const evaluator = createPolicyEvaluator(payoutPolicy);
    const mw = enforcePolicy(evaluator, {
      action: 'payouts:create',
      resource: { type: 'payout', tenantId: 'tenant:acme' },
    });

    const { req, res } = createMockReqRes({
      headers: {
        'x-user-id': 'user:mallory',
        'x-tenant-id': 'tenant:acme',
        'x-user-roles': 'finance',
        'x-user-scopes': 'payouts:write',
        'x-region': 'IR',
      },
    } as Partial<Request>);

    expect(extractSubjectFromRequest(req).id).toBe('user:mallory');
    let capturedErr: unknown;
    const next = vi.fn((err?: unknown) => {
      capturedErr = err;
    }) as unknown as NextFunction;

    await mw(req, res, next);
    expect(capturedErr).toBeInstanceOf(Error);
    expect((capturedErr as AppError).name).toBe('AppError');
    expect((capturedErr as AppError).statusCode).toBe(403);
    expect((capturedErr as AppError).code).toBe('ERR_POLICY_DENIED');
  });

  it('allows would-be denied requests through in dry_run mode with telemetry header', async () => {
    const increments: string[] = [];
    const evaluator = createPolicyEvaluator(payoutPolicy);
    const mw = enforcePolicy(evaluator, {
      action: 'payouts:create',
      resource: { type: 'payout', tenantId: 'tenant:other' },
      mode: 'dry_run',
      metrics: { increment: (name) => increments.push(name) },
    });

    const { req, res, headers } = createMockReqRes();
    const next = vi.fn() as unknown as NextFunction;

    await mw(req, res, next);
    expect(next).toHaveBeenCalledWith();
    expect(headers[POLICY_DRY_RUN_HEADER]).toBe('would-deny');
    expect(increments).toContain('policy.enforce.dry_run_would_deny');
  });

  it('blocks unfulfilled step-up MFA obligations and fails closed on indeterminate decisions', async () => {
    const stepUpEvaluator = createPolicyEvaluator({
      id: 'step-up-policy',
      version: '1.0',
      algorithm: 'deny-overrides',
      rules: [
        {
          id: 'permit-with-step-up',
          effect: 'permit',
          actions: ['payouts:create'],
          resourceTypes: ['payout'],
          reasonCode: 'HIGH_VALUE_STEP_UP',
          obligations: [{ id: 'mfa-step-up', type: 'require_step_up_mfa' }],
        },
      ],
    });

    const mw = enforcePolicy(stepUpEvaluator, {
      action: 'payouts:create',
      resource: { type: 'payout' },
    });
    const { req, res } = createMockReqRes();
    let stepUpErr: unknown;
    await mw(req, res, ((err?: unknown) => {
      stepUpErr = err;
    }) as NextFunction);

    expect(stepUpErr).toBeInstanceOf(Error);
    expect((stepUpErr as AppError).name).toBe('AppError');
    expect((stepUpErr as AppError).statusCode).toBe(401);
    expect((stepUpErr as AppError).code).toBe('ERR_AUTH_STEP_UP_REQUIRED');

    const indEvaluator = createPolicyEvaluator({
      id: 'ind-policy',
      version: '1.0',
      algorithm: 'deny-overrides',
      rules: [
        {
          id: 'boom',
          effect: 'permit',
          actions: ['*'],
          resourceTypes: ['*'],
          conditions: {
            predicate: () => {
              throw new Error('upstream policy snapshot corrupt');
            },
          },
          reasonCode: 'ERR',
        },
      ],
    });
    const indMw = enforcePolicy(indEvaluator, {
      action: 'payouts:create',
      resource: { type: 'payout' },
    });
    let indErr: unknown;
    await indMw(req, res, ((err?: unknown) => {
      indErr = err;
    }) as NextFunction);
    expect((indErr as AppError).statusCode).toBe(503);
    expect((indErr as AppError).code).toBe('ERR_POLICY_INDETERMINATE');
  });
});
