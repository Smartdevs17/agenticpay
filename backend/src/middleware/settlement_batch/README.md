# Settlement Batch with Partial-Failure Semantics (`#1715`)

Partitions inbound settlement batches (`backend/src/middleware/settlement_batch`) and executes settlement payouts with per-item isolation, failure-ratio circuit breaking, retryable-item classification, and structured telemetry (`workers/src/jobs/settlement_batch.ts`).
