# Escrow settlement batch with resumable progress

Resumable chunked settlement batch coordination and mobile resume control live under:

- `contracts/escrow/settlement_batch/index.ts` — `SettlementBatchCoordinator`, `InMemorySettlementBatchStore`, canonical manifest digesting, and structured `settlement_batch.*` telemetry
- `mobile/src/features/settlement_batch.ts` — `MobileSettlementBatchController`, checkpoint storage, and mobile progress view model

## Resumable flow

1. Call `createBatch` with a deterministic item list. Re-opening with the same `(batchId, tenantId, manifestDigest)` resumes idempotently (`resumed: true`); mismatched manifests raise `409 BATCH_CONFLICT`.
2. Commit numbered chunks (`sequence === nextSequence`) via `commitChunk`. Identical retries return `duplicate: true`; out-of-order sequences return `409 OUT_OF_ORDER` with `expectedSequence`; conflicting chunks return `409 CHUNK_CONFLICT`; expired windows return `410 BATCH_EXPIRED`.
3. `MobileSettlementBatchController.resumeRemaining` synchronizes against the remote checkpoint and resumes from `checkpoint.remainingItemIds` and `checkpoint.nextSequence` across network interruptions without re-settling completed items.
4. Once `remainingItemIds` is empty, `finalize` transitions the batch to `settled`.

## Tests

- `contracts/escrow/settlement_batch/index.test.ts`
- `mobile/src/features/settlement_batch.test.ts`
