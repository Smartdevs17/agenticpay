# Self-Serve Backoff Policy (`contracts/receipt_chain/backoff_policy`)

Deterministic exponential backoff and retry-budget enforcement for self-serve contract and payout flows (#1745).

- Strict fail-closed validation (`validateSelfServeBackoffPolicy`).
- Deterministic `none` / `equal` / `full` jitter (`computeSelfServeBackoffMs`).
- Explicit retryable-error allowlist, `Retry-After` capping, and cumulative `maxTotalWaitMs` budget enforcement (`evaluateSelfServeRetry`).
- Wired into self-serve batch payout retries in `contracts/batch_payout/backoff_policy.ts`.
