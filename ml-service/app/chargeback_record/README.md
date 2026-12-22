# Chargeback Record with Staged Rollout

Staged-rollout chargeback record exposure across the ML scoring service and backend service (Issue #1730).

## Scope

- `ml-service/app/chargeback_record/__init__.py` — Python `ChargebackRecordRolloutEngine` with deterministic FNV-1a cohort bucketing (`canary` / `ramp` / `ga`), allowlist/denylist precedence, calibrated chargeback risk scoring, and automatic kill-switch rollback when observed error rate exceeds the budget.
- `backend/src/services/chargeback_record.ts` — TypeScript `ChargebackRecordService` using the identical `computeRolloutBucket(tenantId, salt)` algorithm to expose chargeback records safely by cohort, manage idempotent ingestion and dispute lifecycle state transitions (`open -> evidence_submitted -> under_review -> won | lost`), and emit telemetry/metrics.

## Rollout Precedence

1. **Kill switch** (`killSwitch = true` or auto-rollback tripped) — blocks all tenants (`kill_switch_active`).
2. **Denylist** — blocks explicitly excluded tenants even if allowlisted (`tenant_denylisted`).
3. **Allowlist** — exposes explicitly opted-in tenants (`tenant_allowlisted`).
4. **Stage & percentage bucket** — exposes tenants with `computeRolloutBucket(tenantId, salt) < effectivePercentage`.

## Observability

- Python emits `chargeback_record.{exposed,gated_out,auto_rollback_tripped}` events and exposes counters via `get_metrics()`.
- TypeScript emits `chargeback_record.{ingested,replayed,exposed,gated_out,transitioned,kill_switch_changed}` events and exposes counters via `getMetrics()`.
