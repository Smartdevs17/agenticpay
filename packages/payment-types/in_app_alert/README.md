# In-App Alert with Graceful Degradation (`packages/payment-types/in_app_alert`)

Implements tenant-scoped in-app alerting with priority queuing, deduplication, TTL expiration, URL scheme validation, and automatic circuit-breaker fallback when the primary alert store is degraded or unreachable.

## Capabilities

- **Graceful Degradation:** Automatically transitions `live -> degraded_cache -> fallback_only` after configurable consecutive transport failures, serves cached/local alerts without failing user requests, skips redundant upstream calls during cooldown, and recovers automatically to `live` when primary probes succeed.
- **Priority-Aware Bounded Buffer:** Retains critical alerts ahead of warning/info alerts under memory pressure, evicting lowest-severity oldest alerts first.
- **Safety & Observability:** Rejects non-relative/non-HTTPS `actionUrl` values, emits structured `onEvent` telemetry, and tracks counters via `getMetrics()`.
- **Developer Portal Controller:** `developer-portal/app/in_app_alert.ts` exposes `createInAppAlertPortalController` with banner degradation state, unread count, publish, acknowledge, and dismiss helpers.
