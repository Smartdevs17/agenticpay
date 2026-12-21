import { describe, expect, it, vi } from 'vitest';
import {
  AgentInvocationRunner,
  createAgentInvocationEvents,
  verifyAgentOverrideChain,
} from './agent_invocation.js';

describe('AgentInvocationRunner with operator override (#1721)', () => {
  it('auto-executes within threshold, pauses high-value calls, and executes upon audited operator approval', async () => {
    const execute = vi.fn(async (req) => ({ tx: `tx_${req.invocationId}` }));
    const events = createAgentInvocationEvents(() => {});
    const runner = new AgentInvocationRunner({
      policy: {
        allowedTools: ['send_payout', 'refund_invoice'],
        maxBudgetMinor: 100_000,
        requireApprovalAboveMinor: 25_000,
        hardBudgetCeilingMinor: 250_000,
      },
      executor: { execute },
      events,
      nowSeconds: () => 1_700_000_000,
    });

    // Under threshold -> executes immediately
    const small = await runner.invoke({
      invocationId: 'inv_small',
      tenantId: 'ten_1',
      agentId: 'agt_1',
      toolName: 'send_payout',
      amountMinor: 10_000,
      currency: 'USD',
      parameters: {},
    });
    expect(small.status).toBe('completed');
    expect(execute).toHaveBeenCalledTimes(1);

    // Above approval threshold -> paused_for_override without calling executor
    const paused = await runner.invoke({
      invocationId: 'inv_big',
      tenantId: 'ten_1',
      agentId: 'agt_1',
      toolName: 'send_payout',
      amountMinor: 60_000,
      currency: 'USD',
      parameters: {},
    });
    expect(paused.status).toBe('paused_for_override');
    expect(execute).toHaveBeenCalledTimes(1);

    // Operator approves with idempotency key
    const approved = await runner.applyOperatorOverride({
      invocationId: 'inv_big',
      action: 'approve',
      operatorId: 'ops_lead',
      operatorRole: 'ops_override',
      reason: 'Verified supplier invoice and CFO sign-off',
      ticketRef: 'FIN-801',
      idempotencyKey: 'idem_app_801',
    });
    expect(approved.replayed).toBe(false);
    expect(approved.record.status).toBe('completed');
    expect(approved.record.overrideId).toBe(approved.audit.overrideId);
    expect(execute).toHaveBeenCalledTimes(2);

    // Idempotent replay does not re-execute tool
    const replay = await runner.applyOperatorOverride({
      invocationId: 'inv_big',
      action: 'approve',
      operatorId: 'ops_lead',
      operatorRole: 'ops_override',
      reason: 'Verified supplier invoice and CFO sign-off',
      ticketRef: 'FIN-801',
      idempotencyKey: 'idem_app_801',
    });
    expect(replay.replayed).toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);

    // Raise budget up to ceiling, reject above ceiling
    await expect(
      runner.applyOperatorOverride({
        invocationId: 'inv_big',
        action: 'raise_budget',
        operatorId: 'adm_1',
        operatorRole: 'admin',
        reason: 'Attempt exceeding hard safety ceiling',
        ticketRef: 'FIN-802',
        idempotencyKey: 'idem_cap_bad',
        newMaxBudgetMinor: 999_999,
      }),
    ).rejects.toMatchObject({ code: 'OVERRIDE_CEILING_EXCEEDED', status: 422 });

    await runner.applyOperatorOverride({
      invocationId: 'inv_big',
      action: 'raise_budget',
      operatorId: 'adm_1',
      operatorRole: 'admin',
      reason: 'Temporary holiday payroll ceiling increase',
      ticketRef: 'FIN-803',
      idempotencyKey: 'idem_cap_ok',
      newMaxBudgetMinor: 200_000,
    });

    const trail = runner.listOverrideAudit();
    expect(trail).toHaveLength(2);
    expect(verifyAgentOverrideChain(trail)).toBe(true);
    expect(events.snapshot()['agent_invocation.override_applied']).toBe(2);
  });

  it('rejects disallowed tools, over-budget calls, and supports operator abort', async () => {
    const runner = new AgentInvocationRunner({
      policy: {
        allowedTools: ['send_payout'],
        maxBudgetMinor: 50_000,
        requireApprovalAboveMinor: 10_000,
        hardBudgetCeilingMinor: 100_000,
      },
    });

    await expect(
      runner.invoke({
        invocationId: 'inv_bad_tool',
        tenantId: 'ten_1',
        agentId: 'agt_1',
        toolName: 'delete_database',
        amountMinor: 0,
        currency: 'USD',
        parameters: {},
      }),
    ).rejects.toMatchObject({ code: 'TOOL_NOT_ALLOWED', status: 403 });

    await runner.invoke({
      invocationId: 'inv_abort_me',
      tenantId: 'ten_1',
      agentId: 'agt_1',
      toolName: 'send_payout',
      amountMinor: 30_000,
      currency: 'USD',
      parameters: {},
    });

    const aborted = await runner.applyOperatorOverride({
      invocationId: 'inv_abort_me',
      action: 'abort',
      operatorId: 'ops_2',
      operatorRole: 'owner',
      reason: 'Suspected duplicate invoice detected during review',
      ticketRef: 'SEC-99',
      idempotencyKey: 'idem_abort_99',
    });
    expect(aborted.record.status).toBe('aborted');
  });
});
