# Org Policy Snapshot (`developer-portal/app/org_policy_snapshot`)

Deterministic organization policy snapshot collector and portal view controller with structured telemetry (#1744).

## Features

- Strict fail-closed validation of org IDs, revision numbers, rule IDs, actions, effects, currencies, and minor-unit caps.
- Deterministic `(priority, id)` ordering and canonical FNV-1a checksum across equivalent inputs.
- Revision diffing (`diffOrgPolicySnapshots` / `collector.diff`) highlighting added, removed, and modified rules.
- Structured telemetry via `onLog`, `onSpan`, and `getCounters()`, plus component-level UI interaction telemetry in `developer-portal/components/org_policy_snapshot.ts`.
