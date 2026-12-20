# Merchant Dashboard Metric Deterministic Replay (`mobile/src/screens/merchant_dashboard_metric`)

Deterministic event-sourced merchant dashboard metrics with canonical replay and digest verification (#1751).

- Deduplicates events by `eventId` and sorts canonically by `(occurredAtMs, sequence, eventId)`.
- Uses exact `bigint` minor-unit arithmetic and integer basis-point rates (`successRateBps`).
- Produces a deterministic `replayDigest` verified against live snapshots in `developer-portal/app/merchant_dashboard_metric.ts`.
