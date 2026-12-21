# Agent invocation with operator override

Agent invocation policy contracts and audited operator overrides live under:

- `packages/agent-sdk/agent_invocation/index.ts` — invocation envelope validation, override role/reason validation, and canonical invocation digests
- `backend/src/lib/agent_invocation.ts` — `AgentInvocationRunner`, tool allowlist & budget enforcement, pause-for-override workflow, SHA-256 hash-chained override audit trail (`verifyAgentOverrideChain`), and `agent_invocation.*` telemetry

## Guardrails & override actions

- Disallowed tools fail closed (`403 TOOL_NOT_ALLOWED`); amounts above `maxBudgetMinor` fail closed (`422 BUDGET_EXCEEDED`); amounts above `requireApprovalAboveMinor` transition to `paused_for_override`.
- Authorized `admin`, `owner`, or `ops_override` callers providing a justification reason (8–240 chars), `ticketRef`, and `idempotencyKey` can `approve`, `abort`, or `raise_budget` (capped at `hardBudgetCeilingMinor`).

## Tests

- `packages/agent-sdk/agent_invocation/index.test.ts`
- `backend/src/lib/agent_invocation.test.ts`
