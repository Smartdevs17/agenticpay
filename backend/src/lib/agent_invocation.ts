/**
 * Agent invocation runner with audited operator overrides (#1721).
 *
 * Enforces tool allowlists, per-invocation spend budgets, and automatic pause
 * thresholds (`paused_for_override`). Authorized operators (`admin`, `owner`,
 * `ops_override`) can approve paused runs, abort runs, or raise the active
 * budget up to `hardBudgetCeilingMinor`, with every override appended to a
 * tamper-evident SHA-256 hash chain and emitted as structured JSON telemetry.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  AgentInvocationError,
  computeInvocationDigest,
  validateAgentInvocationRequest,
  validateAgentOperatorOverride,
  type AgentInvocationPolicy,
  type AgentInvocationRequest,
  type AgentInvocationStatus,
  type AgentOperatorOverrideInput,
  type AgentOverrideAction,
  type AgentOverrideRole,
} from '../../../packages/agent-sdk/agent_invocation/index.js';

export interface AgentInvocationRecord {
  invocationId: string;
  tenantId: string;
  agentId: string;
  toolName: string;
  amountMinor: number;
  currency: string;
  parameters: Record<string, unknown>;
  digest: string;
  status: AgentInvocationStatus;
  pauseReason: string | null;
  output: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
  overrideId: string | null;
}

export interface AgentOverrideAuditEntry {
  overrideId: string;
  invocationId: string;
  tenantId: string;
  action: AgentOverrideAction;
  operatorId: string;
  operatorRole: AgentOverrideRole;
  reason: string;
  ticketRef: string;
  newMaxBudgetMinor: number | null;
  correlationId: string | null;
  timestamp: number;
  prevHash: string;
  entryHash: string;
}

export interface AgentToolExecutor {
  execute(request: AgentInvocationRequest): Promise<Record<string, unknown>>;
}

export interface AgentInvocationEvents {
  emit(event: string, fields: Record<string, unknown>): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createAgentInvocationEvents(
  write: (line: string) => void = (line) => console.info(line),
): AgentInvocationEvents {
  const counters = new Map<string, number>();
  return {
    emit(event, fields) {
      counters.set(event, (counters.get(event) ?? 0) + 1);
      try {
        write(JSON.stringify({ service: 'agent-invocation', event, ...fields }));
      } catch {
        // Observability errors must never disrupt agent execution.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

const GENESIS_HASH = '0'.repeat(64);

function hashAuditEntry(entry: Omit<AgentOverrideAuditEntry, 'entryHash'>): string {
  return createHash('sha256').update(JSON.stringify(entry)).digest('hex');
}

export function verifyAgentOverrideChain(entries: readonly AgentOverrideAuditEntry[]): boolean {
  let prev = GENESIS_HASH;
  for (const entry of entries) {
    if (entry.prevHash !== prev) return false;
    const { entryHash, ...unsigned } = entry;
    if (hashAuditEntry(unsigned) !== entryHash) return false;
    prev = entryHash;
  }
  return true;
}

export interface AgentInvocationRunnerOptions {
  policy: AgentInvocationPolicy;
  executor?: AgentToolExecutor;
  events?: AgentInvocationEvents;
  nowSeconds?: () => number;
}

export class AgentInvocationRunner {
  private policy: AgentInvocationPolicy;
  private readonly executor: AgentToolExecutor;
  readonly events: AgentInvocationEvents;
  private readonly nowSeconds: () => number;
  private readonly records = new Map<string, AgentInvocationRecord>();
  private readonly auditChain: AgentOverrideAuditEntry[] = [];
  private readonly overrideIdem = new Map<
    string,
    { digest: string; record: AgentInvocationRecord; audit: AgentOverrideAuditEntry }
  >();

  constructor(options: AgentInvocationRunnerOptions) {
    this.policy = {
      ...options.policy,
      allowedTools: [...options.policy.allowedTools],
    };
    this.executor = options.executor ?? {
      execute: async (req) => ({ executed: true, tool: req.toolName, amountMinor: req.amountMinor }),
    };
    this.events = options.events ?? createAgentInvocationEvents(() => {});
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  getInvocation(invocationId: string): AgentInvocationRecord | null {
    const rec = this.records.get(invocationId);
    return rec ? { ...rec, parameters: { ...rec.parameters }, output: rec.output ? { ...rec.output } : null } : null;
  }

  listOverrideAudit(): readonly AgentOverrideAuditEntry[] {
    return this.auditChain.map((e) => ({ ...e }));
  }

  async invoke(rawRequest: AgentInvocationRequest): Promise<AgentInvocationRecord> {
    const request = validateAgentInvocationRequest(rawRequest);
    if (this.records.has(request.invocationId)) {
      throw new AgentInvocationError('INVOCATION_EXISTS', `invocation ${request.invocationId} already exists`);
    }

    if (!this.policy.allowedTools.includes(request.toolName)) {
      this.events.emit('agent_invocation.denied', {
        invocationId: request.invocationId,
        toolName: request.toolName,
        reason: 'tool_not_allowed',
        correlationId: request.correlationId,
      });
      throw new AgentInvocationError(
        'TOOL_NOT_ALLOWED',
        `tool "${request.toolName}" is not in agent policy allowlist`,
      );
    }

    if (request.amountMinor > this.policy.maxBudgetMinor) {
      this.events.emit('agent_invocation.denied', {
        invocationId: request.invocationId,
        amountMinor: request.amountMinor,
        maxBudgetMinor: this.policy.maxBudgetMinor,
        reason: 'budget_exceeded',
        correlationId: request.correlationId,
      });
      throw new AgentInvocationError(
        'BUDGET_EXCEEDED',
        `amount ${request.amountMinor} exceeds policy maxBudgetMinor ${this.policy.maxBudgetMinor}`,
        { maxBudgetMinor: this.policy.maxBudgetMinor },
      );
    }

    const now = this.nowSeconds();
    const digest = computeInvocationDigest(request);

    if (request.amountMinor > this.policy.requireApprovalAboveMinor) {
      const paused: AgentInvocationRecord = {
        invocationId: request.invocationId,
        tenantId: request.tenantId,
        agentId: request.agentId,
        toolName: request.toolName,
        amountMinor: request.amountMinor,
        currency: request.currency,
        parameters: { ...request.parameters },
        digest,
        status: 'paused_for_override',
        pauseReason: 'amount_exceeds_auto_approval_threshold',
        output: null,
        createdAt: now,
        updatedAt: now,
        overrideId: null,
      };
      this.records.set(paused.invocationId, paused);
      this.events.emit('agent_invocation.paused_for_override', {
        invocationId: paused.invocationId,
        tenantId: paused.tenantId,
        toolName: paused.toolName,
        amountMinor: paused.amountMinor,
        correlationId: request.correlationId,
      });
      return this.getInvocation(paused.invocationId)!;
    }

    return this.executeAndStore(request, digest, now, null);
  }

  async applyOperatorOverride(rawInput: AgentOperatorOverrideInput): Promise<{
    record: AgentInvocationRecord;
    audit: AgentOverrideAuditEntry;
    replayed: boolean;
  }> {
    let input;
    try {
      input = validateAgentOperatorOverride(rawInput);
    } catch (error) {
      if (error instanceof AgentInvocationError && error.code === 'OVERRIDE_FORBIDDEN') {
        this.events.emit('agent_invocation.override_denied', {
          invocationId: rawInput.invocationId,
          operatorId: rawInput.operatorId,
          role: rawInput.operatorRole,
          correlationId: rawInput.correlationId,
        });
      }
      throw error;
    }

    const idemDigest = createHash('sha256')
      .update(
        JSON.stringify({
          invocationId: input.invocationId,
          action: input.action,
          operatorId: input.operatorId,
          ticketRef: input.ticketRef,
          newMaxBudgetMinor: input.newMaxBudgetMinor ?? null,
        }),
      )
      .digest('hex');

    const cached = this.overrideIdem.get(input.idempotencyKey);
    if (cached) {
      if (cached.digest !== idemDigest) {
        throw new AgentInvocationError(
          'IDEMPOTENCY_CONFLICT',
          'idempotencyKey already used with a different override payload',
        );
      }
      return {
        record: { ...cached.record },
        audit: { ...cached.audit },
        replayed: true,
      };
    }

    const existing = this.records.get(input.invocationId);
    if (!existing) {
      throw new AgentInvocationError('INVOCATION_NOT_FOUND', `invocation ${input.invocationId} not found`);
    }

    const now = this.nowSeconds();
    const overrideId = `aov_${randomUUID()}`;
    let updated: AgentInvocationRecord;

    if (input.action === 'approve') {
      if (existing.status !== 'paused_for_override') {
        throw new AgentInvocationError(
          'INVOCATION_CLOSED',
          `invocation ${existing.invocationId} is ${existing.status}, not paused_for_override`,
        );
      }
      updated = await this.executeAndStore(
        {
          invocationId: existing.invocationId,
          tenantId: existing.tenantId,
          agentId: existing.agentId,
          toolName: existing.toolName,
          amountMinor: existing.amountMinor,
          currency: existing.currency,
          parameters: existing.parameters,
          correlationId: input.correlationId,
        },
        existing.digest,
        existing.createdAt,
        overrideId,
      );
    } else if (input.action === 'abort') {
      if (existing.status === 'completed' || existing.status === 'aborted') {
        throw new AgentInvocationError(
          'INVOCATION_CLOSED',
          `invocation ${existing.invocationId} is already ${existing.status}`,
        );
      }
      updated = {
        ...existing,
        status: 'aborted',
        pauseReason: null,
        updatedAt: now,
        overrideId,
      };
      this.records.set(updated.invocationId, updated);
      this.events.emit('agent_invocation.aborted', {
        invocationId: updated.invocationId,
        operatorId: input.operatorId,
        ticketRef: input.ticketRef,
        correlationId: input.correlationId,
      });
    } else {
      const nextMax = input.newMaxBudgetMinor!;
      if (nextMax > this.policy.hardBudgetCeilingMinor) {
        throw new AgentInvocationError(
          'OVERRIDE_CEILING_EXCEEDED',
          `newMaxBudgetMinor ${nextMax} exceeds hard ceiling ${this.policy.hardBudgetCeilingMinor}`,
          { ceiling: this.policy.hardBudgetCeilingMinor },
        );
      }
      this.policy = { ...this.policy, maxBudgetMinor: nextMax };
      updated = { ...existing, updatedAt: now, overrideId };
      this.records.set(updated.invocationId, updated);
    }

    const prevHash = this.auditChain[this.auditChain.length - 1]?.entryHash ?? GENESIS_HASH;
    const unsigned: Omit<AgentOverrideAuditEntry, 'entryHash'> = {
      overrideId,
      invocationId: existing.invocationId,
      tenantId: existing.tenantId,
      action: input.action,
      operatorId: input.operatorId,
      operatorRole: input.operatorRole,
      reason: input.reason,
      ticketRef: input.ticketRef,
      newMaxBudgetMinor: input.newMaxBudgetMinor ?? null,
      correlationId: input.correlationId ?? null,
      timestamp: now,
      prevHash,
    };
    const audit: AgentOverrideAuditEntry = {
      ...unsigned,
      entryHash: hashAuditEntry(unsigned),
    };
    this.auditChain.push(audit);
    this.overrideIdem.set(input.idempotencyKey, { digest: idemDigest, record: updated, audit });

    this.events.emit('agent_invocation.override_applied', {
      invocationId: existing.invocationId,
      overrideId,
      action: input.action,
      operatorId: input.operatorId,
      ticketRef: input.ticketRef,
      correlationId: input.correlationId,
    });

    return {
      record: this.getInvocation(updated.invocationId)!,
      audit: { ...audit },
      replayed: false,
    };
  }

  private async executeAndStore(
    request: AgentInvocationRequest,
    digest: string,
    createdAt: number,
    overrideId: string | null,
  ): Promise<AgentInvocationRecord> {
    const now = this.nowSeconds();
    try {
      const output = await this.executor.execute(request);
      const completed: AgentInvocationRecord = {
        invocationId: request.invocationId,
        tenantId: request.tenantId,
        agentId: request.agentId,
        toolName: request.toolName,
        amountMinor: request.amountMinor,
        currency: request.currency,
        parameters: { ...request.parameters },
        digest,
        status: 'completed',
        pauseReason: null,
        output: { ...output },
        createdAt,
        updatedAt: now,
        overrideId,
      };
      this.records.set(completed.invocationId, completed);
      this.events.emit('agent_invocation.completed', {
        invocationId: completed.invocationId,
        tenantId: completed.tenantId,
        toolName: completed.toolName,
        amountMinor: completed.amountMinor,
        overrideId,
        correlationId: request.correlationId,
      });
      return this.getInvocation(completed.invocationId)!;
    } catch (error) {
      const failed: AgentInvocationRecord = {
        invocationId: request.invocationId,
        tenantId: request.tenantId,
        agentId: request.agentId,
        toolName: request.toolName,
        amountMinor: request.amountMinor,
        currency: request.currency,
        parameters: { ...request.parameters },
        digest,
        status: 'failed',
        pauseReason: null,
        output: null,
        createdAt,
        updatedAt: now,
        overrideId,
      };
      this.records.set(failed.invocationId, failed);
      this.events.emit('agent_invocation.failed', {
        invocationId: failed.invocationId,
        toolName: failed.toolName,
        correlationId: request.correlationId,
      });
      throw new AgentInvocationError(
        'EXECUTION_FAILED',
        `agent tool "${request.toolName}" failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
