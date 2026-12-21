import { describe, expect, it } from 'vitest';
import {
  AgentInvocationError,
  computeInvocationDigest,
  validateAgentInvocationRequest,
  validateAgentOperatorOverride,
} from './index.js';

describe('packages/agent-sdk/agent_invocation (#1721)', () => {
  it('validates invocation envelopes, computes deterministic digests, and checks override authorization', () => {
    const req = validateAgentInvocationRequest({
      invocationId: 'inv_1',
      tenantId: 'ten_1',
      agentId: 'agt_pay',
      toolName: 'disburse_payout',
      amountMinor: 25_000,
      currency: 'usd',
      parameters: { recipient: 'ben_1' },
    });
    expect(req.currency).toBe('USD');
    expect(computeInvocationDigest(req)).toMatch(/^[0-9a-f]{64}$/);

    const ovr = validateAgentOperatorOverride({
      invocationId: 'inv_1',
      action: 'approve',
      operatorId: 'ops_1',
      operatorRole: 'ops_override',
      reason: 'Approved high-value supplier payout after phone callback',
      ticketRef: 'OPS-501',
      idempotencyKey: 'idem_ovr_501',
    });
    expect(ovr.operatorRole).toBe('ops_override');

    expect(() =>
      validateAgentOperatorOverride({
        invocationId: 'inv_1',
        action: 'approve',
        operatorId: 'usr_1',
        operatorRole: 'viewer',
        reason: 'Not allowed role',
        ticketRef: 'OPS-502',
        idempotencyKey: 'idem_ovr_502',
      }),
    ).toThrowError(expect.objectContaining({ code: 'OVERRIDE_FORBIDDEN', status: 403 }));

    expect(() =>
      validateAgentOperatorOverride({
        invocationId: 'inv_1',
        action: 'raise_budget',
        operatorId: 'ops_1',
        operatorRole: 'admin',
        reason: 'Valid length justification reason',
        ticketRef: 'OPS-503',
        idempotencyKey: 'idem_ovr_503',
      }),
    ).toThrow(AgentInvocationError);
  });
});
