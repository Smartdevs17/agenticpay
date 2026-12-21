/**
 * Agent invocation contract and operator override validation (#1721).
 *
 * Defines the typed envelope for invoking payment-capable agents under strict
 * tool-allowlist and spend-budget guardrails, along with audited operator
 * overrides (`approve`, `abort`, `raise_budget`) when an invocation pauses for
 * manual approval or hits an automated budget cap.
 */
import { createHash } from 'node:crypto';

export const AGENT_OVERRIDE_ROLES = ['admin', 'owner', 'ops_override'] as const;
export type AgentOverrideRole = (typeof AGENT_OVERRIDE_ROLES)[number];

export type AgentOverrideAction = 'approve' | 'abort' | 'raise_budget';

export type AgentInvocationStatus =
  | 'completed'
  | 'paused_for_override'
  | 'aborted'
  | 'failed';

export interface AgentInvocationPolicy {
  allowedTools: readonly string[];
  maxBudgetMinor: number;
  /** Amounts strictly above this threshold pause for operator override approval. */
  requireApprovalAboveMinor: number;
  /** Hard safety ceiling that even an operator override cannot exceed. */
  hardBudgetCeilingMinor: number;
}

export interface AgentInvocationRequest {
  invocationId: string;
  tenantId: string;
  agentId: string;
  toolName: string;
  amountMinor: number;
  currency: string;
  parameters: Record<string, unknown>;
  correlationId?: string;
}

export interface AgentOperatorOverrideInput {
  invocationId: string;
  action: AgentOverrideAction;
  operatorId: string;
  operatorRole: string;
  reason: string;
  ticketRef: string;
  idempotencyKey: string;
  newMaxBudgetMinor?: number;
  correlationId?: string;
}

export type AgentInvocationErrorCode =
  | 'INVALID_INPUT'
  | 'INVOCATION_EXISTS'
  | 'INVOCATION_NOT_FOUND'
  | 'INVOCATION_CLOSED'
  | 'TOOL_NOT_ALLOWED'
  | 'BUDGET_EXCEEDED'
  | 'OVERRIDE_FORBIDDEN'
  | 'OVERRIDE_CEILING_EXCEEDED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'EXECUTION_FAILED';

export const AGENT_INVOCATION_HTTP_STATUS: Record<AgentInvocationErrorCode, number> = {
  INVALID_INPUT: 422,
  INVOCATION_EXISTS: 409,
  INVOCATION_NOT_FOUND: 404,
  INVOCATION_CLOSED: 409,
  TOOL_NOT_ALLOWED: 403,
  BUDGET_EXCEEDED: 422,
  OVERRIDE_FORBIDDEN: 403,
  OVERRIDE_CEILING_EXCEEDED: 422,
  IDEMPOTENCY_CONFLICT: 409,
  EXECUTION_FAILED: 502,
};

export class AgentInvocationError extends Error {
  readonly code: AgentInvocationErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(
    code: AgentInvocationErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AgentInvocationError';
    this.code = code;
    this.status = AGENT_INVOCATION_HTTP_STATUS[code];
    this.details = details;
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY = /^[A-Z]{3,6}$/;
const ROLE_SET = new Set<string>(AGENT_OVERRIDE_ROLES);

export function validateAgentInvocationRequest(request: AgentInvocationRequest): AgentInvocationRequest {
  if (
    !SAFE_ID.test(request.invocationId) ||
    !SAFE_ID.test(request.tenantId) ||
    !SAFE_ID.test(request.agentId) ||
    !SAFE_ID.test(request.toolName)
  ) {
    throw new AgentInvocationError(
      'INVALID_INPUT',
      'invocationId, tenantId, agentId, and toolName must be valid identifiers',
    );
  }
  if (!Number.isSafeInteger(request.amountMinor) || request.amountMinor < 0) {
    throw new AgentInvocationError('INVALID_INPUT', 'amountMinor must be a non-negative safe integer');
  }
  const currency = request.currency.trim().toUpperCase();
  if (!CURRENCY.test(currency)) {
    throw new AgentInvocationError('INVALID_INPUT', 'currency must be a 3-6 letter code');
  }
  return {
    ...request,
    currency,
    parameters: { ...request.parameters },
  };
}

export function validateAgentOperatorOverride(
  input: AgentOperatorOverrideInput,
): AgentOperatorOverrideInput & { operatorRole: AgentOverrideRole } {
  if (!ROLE_SET.has(input.operatorRole)) {
    throw new AgentInvocationError(
      'OVERRIDE_FORBIDDEN',
      `role "${input.operatorRole}" is not authorized to override agent invocations`,
    );
  }
  if (
    !SAFE_ID.test(input.invocationId) ||
    !SAFE_ID.test(input.operatorId) ||
    !SAFE_ID.test(input.ticketRef) ||
    !SAFE_ID.test(input.idempotencyKey)
  ) {
    throw new AgentInvocationError(
      'INVALID_INPUT',
      'invocationId, operatorId, ticketRef, and idempotencyKey must be valid identifiers',
    );
  }
  const reason = input.reason.trim();
  if (reason.length < 8 || reason.length > 240) {
    throw new AgentInvocationError('INVALID_INPUT', 'reason must be between 8 and 240 characters');
  }
  if (input.action !== 'approve' && input.action !== 'abort' && input.action !== 'raise_budget') {
    throw new AgentInvocationError('INVALID_INPUT', `unsupported override action "${String(input.action)}"`);
  }
  if (input.action === 'raise_budget') {
    if (
      input.newMaxBudgetMinor === undefined ||
      !Number.isSafeInteger(input.newMaxBudgetMinor) ||
      input.newMaxBudgetMinor <= 0
    ) {
      throw new AgentInvocationError('INVALID_INPUT', 'raise_budget requires positive newMaxBudgetMinor');
    }
  }
  return {
    ...input,
    reason,
    operatorRole: input.operatorRole as AgentOverrideRole,
  };
}

export function computeInvocationDigest(request: AgentInvocationRequest): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        invocationId: request.invocationId,
        tenantId: request.tenantId,
        agentId: request.agentId,
        toolName: request.toolName,
        amountMinor: request.amountMinor,
        currency: request.currency.trim().toUpperCase(),
      }),
    )
    .digest('hex');
}
