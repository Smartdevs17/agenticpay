# Merchant Dashboard Metric — Public API Service

Wires merchant dashboard metrics under the public API with strict API key/tenant authorization, idempotent transaction event ingestion, deterministic window aggregation, replay token resolution, and observability hooks (Issue #1709).

## Scope

- `backend/src/services/merchant_dashboard_metric/index.ts` — Core `PublicMerchantDashboardMetricService` (validation, tenant/merchant authorization, idempotent ingestion, `hour`/`day`/`week`/`month` aggregation, cursor pagination, TTL caching, SHA-256 replay registry, and observability sinks).
- `developer-portal/app/merchant_dashboard_metric.ts` — Public API v1 HTTP handlers (`GET /api/v1/merchants/:merchantId/metrics`, `POST /api/v1/merchants/:merchantId/metrics/events`, `GET /api/v1/merchants/metrics/replay`), typed portal client, and backwards-compatible operator endpoints (`#1751`).

## Public API Contract

| Endpoint | Scope | Description |
| --- | --- | --- |
| `GET /api/v1/merchants/:merchantId/metrics` | `metrics:read` | Query paginated merchant dashboard metrics (`type`, `range`, `limit`, `cursor`) with `X-API-Version` and `X-Replay-Token` headers. |
| `POST /api/v1/merchants/:merchantId/metrics/events` | `metrics:write` | Record a merchant transaction event (`succeeded`, `failed`, `refunded`) idempotently by `(tenantId, merchantId, eventId)`. |
| `GET /api/v1/merchants/metrics/replay?token=<token>` | `metrics:replay` | Resolve an exact historical metric snapshot by its deterministic SHA-256 replay token (tenant-isolated). |

## Supported Metrics

- `transaction_volume` — Total transactions in the selected window
- `success_rate` — Ratio of succeeded transactions (`0..1`)
- `average_value` — Mean USD value of succeeded transactions
- `failed_transactions` — Count of failed transactions
- `gross_volume_usd` — Total USD volume of succeeded transactions
- `refund_rate` — Ratio of refunded transactions (`0..1`)

## Safety & Observability

- **Fail-closed tenant isolation:** Missing scopes return `403 INSUFFICIENT_SCOPE`; cross-tenant or unauthorized merchant IDs return `403 MERCHANT_ACCESS_DENIED`.
- **Idempotency:** Duplicate `(tenantId, merchantId, eventId)` submissions with identical payloads return `200` with `replayed: true`; conflicting payloads return `409 IDEMPOTENCY_CONFLICT`.
- **Observability:** Emits structured logs (`merchant_dashboard_metric.{ingested,event_replayed,queried,cache_hit,replayed,auth_denied}`), metric observations, trace spans, and counters via `getObservabilitySnapshot()`.
