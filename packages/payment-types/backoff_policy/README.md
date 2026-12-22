# Deterministic Backoff Policy (`packages/payment-types/backoff_policy`)

Provides deterministic retry scheduling and reproducible failure-trace replay across backend, workers, and the developer portal.

## Capabilities

- **Strategies:** `fixed`, `linear`, `exponential`, and `decorrelated_jitter`.
- **Deterministic Jitter:** Derives uniform jitter units via SHA-256 over `(policyId, seedSalt, replayKey, attempt)` so replaying identical traces produces identical retry delays and SHA-256 audit digests across runtimes.
- **Safety Guards:** Enforces `maxDelayMs`, `maxAttempts`, cumulative `budgetCapMs`, and fail-fast halting for non-retryable error codes (`AUTH_INVALID`, `POLICY_DENIED`, `INVALID_SIGNATURE`, `INSUFFICIENT_FUNDS`, `SCHEMA_VALIDATION_FAILED`, plus custom codes).
- **Observability:** Structured `onEvent` telemetry hook and live metrics snapshot (`getMetrics()`).
- **Developer Portal Integration:** `developer-portal/components/backoff_policy.ts` exposes `createDeterministicBackoffReplayController` alongside the existing `createPortalBackoffStream` helper.
