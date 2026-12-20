import { describe, expect, it, vi } from 'vitest';
import {
  LoyaltyCreditLedger,
  createLoyaltyCreditEvents,
} from '../../webhooks/loyalty_credit/index.js';
import {
  createLoyaltyOverrideExecutor,
  requireLoyaltyOperatorOverride,
  type LoyaltyMiddlewareRequest,
  type LoyaltyMiddlewareResponse,
} from '../loyalty_credit.js';

function createMockRes(): {
  res: LoyaltyMiddlewareResponse;
  statusCode: number;
  body: Record<string, unknown> | null;
} {
  const state = { statusCode: 200, body: null as Record<string, unknown> | null };
  const res: LoyaltyMiddlewareResponse = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(payload: Record<string, unknown>) {
      state.body = payload;
    },
  };
  return {
    res,
    get statusCode() {
      return state.statusCode;
    },
    get body() {
      return state.body;
    },
  };
}

describe('loyalty_credit operator override middleware (#1737)', () => {
  it('authorizes valid operator overrides and executes them against the ledger', () => {
    const events = createLoyaltyCreditEvents(() => {});
    const ledger = new LoyaltyCreditLedger({ events, nowSeconds: () => 1_700_000_000 });
    const guard = requireLoyaltyOperatorOverride({ events, maxOverrideMinor: 100_000 });
    const execute = createLoyaltyOverrideExecutor(ledger);

    const req: LoyaltyMiddlewareRequest = {
      user: { id: 'ops_1', role: 'ops_override', tenantId: 'ten_1' },
      headers: {
        'x-override-reason': 'Goodwill credit for delayed payout settlement',
        'x-override-ticket': 'SUP-9012',
        'idempotency-key': 'idem_ovr_9012',
        'x-request-id': 'req_9012',
      },
      body: {
        customerId: 'cust_42',
        action: 'grant',
        amountMinor: 60_000,
        currency: 'USD',
      },
    };
    const mock = createMockRes();
    const next = vi.fn();

    guard(req, mock.res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.loyaltyOverride).toMatchObject({
      operatorId: 'ops_1',
      operatorRole: 'ops_override',
      ticketRef: 'SUP-9012',
      correlationId: 'req_9012',
    });

    execute(req, mock.res);
    expect(mock.statusCode).toBe(200);
    expect(mock.body).toMatchObject({
      balanceMinor: 60_000,
      replayed: false,
      auditChainValid: true,
    });
    expect(events.snapshot()['loyalty_credit.override_authorized']).toBe(1);
    expect(events.snapshot()['loyalty_credit.override_applied']).toBe(1);
  });

  it('rejects unauthenticated, unauthorized, under-justified, and over-ceiling override attempts', () => {
    const events = createLoyaltyCreditEvents(() => {});
    const guard = requireLoyaltyOperatorOverride({ events, maxOverrideMinor: 50_000 });
    const next = vi.fn();

    // Unauthenticated -> 401
    const r1 = createMockRes();
    guard({ headers: {} }, r1.res, next);
    expect(r1.statusCode).toBe(401);

    // Non-operator role -> 403
    const r2 = createMockRes();
    guard({ user: { id: 'usr_1', role: 'viewer' }, headers: {} }, r2.res, next);
    expect(r2.statusCode).toBe(403);

    // Short reason -> 422
    const r3 = createMockRes();
    guard(
      {
        user: { id: 'adm_1', role: 'admin' },
        headers: {
          'x-override-reason': 'short',
          'x-override-ticket': 'SUP-1',
          'idempotency-key': 'idem_1',
        },
      },
      r3.res,
      next,
    );
    expect(r3.statusCode).toBe(422);

    // Exceeds middleware ceiling -> 422
    const r4 = createMockRes();
    guard(
      {
        user: { id: 'adm_1', role: 'admin' },
        headers: {
          'x-override-reason': 'Excessive credit request over ceiling',
          'x-override-ticket': 'SUP-2',
          'idempotency-key': 'idem_2',
        },
        body: { amountMinor: 99_999 },
      },
      r4.res,
      next,
    );
    expect(r4.statusCode).toBe(422);
    expect(r4.body?.error).toMatchObject({ code: 'OVERRIDE_LIMIT_EXCEEDED' });
    expect(next).not.toHaveBeenCalled();
    expect(events.snapshot()['loyalty_credit.override_denied']).toBe(4);
  });
});
