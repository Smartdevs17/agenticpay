# Feature-Flagged Tax Jurisdiction Mapping (`backend/src/lib/tax_jurisdiction_mapping`)

Ships tax jurisdiction mapping gated behind `tax_jurisdiction_mapping` (#1746).

## Flag Controls

- `enabled: false`: Global kill switch (disables mapping for all tenants).
- `denyTenants`: Explicit deny list taking precedence over allowlist and rollout percentage.
- `allowTenants`: Explicit allowlist for staged tenant opt-in.
- `rolloutPercent` (`0..100`): Deterministic FNV-1a tenant bucketing.

## Observability

- Structured telemetry events: `tax_jurisdiction_mapping.flag_disabled`, `tax_jurisdiction_mapping.resolved`, `tax_jurisdiction_mapping.unresolved`.
- Counters exposed via `mapper.getCounters()`.
- Companion Agent SDK client in `packages/agent-sdk/tax_jurisdiction_mapping.ts`.
