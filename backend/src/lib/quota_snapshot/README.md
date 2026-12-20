# Quota Snapshot (`backend/src/lib/quota_snapshot`)

Resilient quota snapshot service with graceful degradation for issue #1750.

## Degradation Tiers

1. **`live`**: Fresh quota telemetry fetched within `timeoutMs`. Cached per tenant for subsequent error fallback.
2. **`stale_cache`**: Served when upstream fails or the circuit breaker is open, provided the last good snapshot is within `maxStaleAgeMs` (default 5 minutes).
3. **`conservative_fallback`**: Served when no valid stale snapshot exists, using conservative static limits (`DEFAULT_CONSERVATIVE_BUCKETS`).

## Observability

- **Structured Events**: `quota_snapshot.live`, `quota_snapshot.degraded`, `quota_snapshot.circuit_open`, `quota_snapshot.circuit_closed` via `onEvent`.
- **Counters**: `service.getCounters()` exposes `liveHits`, `staleCacheHits`, `conservativeFallbacks`, `upstreamErrors`, and `circuitOpens`.
- **Tracing**: `onTrace` emits span timing and `degradationMode` / `degraded` attributes.
