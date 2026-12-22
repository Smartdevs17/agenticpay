# Session Refresh with Idempotent Delivery

Receipt-chain session refresh ledger and idempotent worker delivery handler (Issue #1726).

## Scope

- `contracts/receipt_chain/session_refresh/index.ts` — `SessionRefreshReceiptLedger` maintaining a hash-chained receipt sequence per session family, strict `(sessionFamilyId, idempotencyKey)` deduplication, short rotation grace window, and automatic family revocation on unauthorized handle reuse.
- `workers/src/handlers/session_refresh.ts` — `SessionRefreshWorkerHandler` bridging queued/HTTP refresh jobs with the receipt ledger and an idempotent downstream delivery sink.

## Delivery & Security Guarantees

1. **Idempotent rotation:** Retrying the same `(sessionFamilyId, idempotencyKey)` with the same payload returns the exact issued receipt (`replayed: true`) without double-rotating or triggering false reuse detection.
2. **Conflict detection:** Reusing an `Idempotency-Key` with a different subject or handle fails closed with `409 IDEMPOTENCY_CONFLICT`.
3. **Compromise containment:** Presenting a retired handle under a new idempotency key after the grace window revokes the entire session family (`401 HANDLE_REUSE_DETECTED`), blocking all further refreshes.
4. **At-most-once downstream dispatch:** The worker tracks completed `receiptId` deliveries so duplicate queue redeliveries never double-dispatch downstream notifications, while transient sink failures (`503`) remain safely retryable with the same `Idempotency-Key`.
5. **Observability:** Structured telemetry events (`session_refresh.*` and `worker.session_refresh.*`) and aggregate metrics (`getMetrics()`).
