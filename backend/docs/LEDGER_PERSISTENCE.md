# Ledger Persistence Boundary (`#1630`)

## Overview

All ledger writes and reads now pass through a dedicated persistence boundary:

- `backend/src/lib/persistence.ts` — `LedgerPersistenceBoundary`, `LedgerPersistenceAdapter`, `InMemoryLedgerPersistenceAdapter`, `PersistenceError`, and `createLedgerStoreAdapter`.
- `backend/src/services/ledger.ts` — `LedgerService`, domain validation, canonical SHA-256 payload digests, single-entry writes, atomic double-entry transfers, and exact `BigInt` account balances.

## Architecture

```text
API / Worker / LedgerWriteService
          │
          ▼
   LedgerService (domain validation, canonical hashing, balance math)
          │
          ▼
LedgerPersistenceBoundary (transactions, idempotency, retries, telemetry)
          │
          ▼
LedgerPersistenceAdapter (InMemoryLedgerPersistenceAdapter / Prisma / SQL)
```

## Key Guarantees

1. **Transactional Atomicity**: Single-entry writes (`persistEntry`) and double-entry transfers (`persistBatch`) run inside `adapter.withTransaction`. Any failure rolls back the entire transaction.
2. **Idempotency & Tamper Detection**: Reusing `(tenantId, idempotencyKey)` with an identical canonical `payloadDigest` returns the original record with `idempotent: true`. Reusing the key with a different payload fails with `DUPLICATE_IDEMPOTENCY_KEY` (`IDEMPOTENCY_CONFLICT` at the service layer).
3. **Bounded Retry Policy**: Only retryable errors (`SERIALIZATION_FAILURE`, `TIMEOUT`, `UNAVAILABLE` with `retryable: true`) are retried up to `maxRetries` with exponential backoff (`baseBackoffMs * 2^(attempt-1)`).
4. **Legacy Compatibility**: `createLedgerStoreAdapter(boundary)` adapts `LedgerPersistenceBoundary` to the `LedgerStore` interface used by `LedgerWriteService` (`backend/src/services/ledger_write.ts`) without breaking existing routes or nonce guards.

## Observability

Structured JSON events and in-process counters (`service.metrics()` / `boundary.metrics()`):

- Persistence: `persistence.tx_begin`, `persistence.tx_commit`, `persistence.tx_rollback`, `persistence.tx_retry`, `persistence.entry_appended`, `persistence.idempotency_hit`, `persistence.error`
- Domain: `ledger.entry_recorded`, `ledger.entry_replayed`, `ledger.transfer_recorded`, `ledger.transfer_replayed`, `ledger.validation_failed`, `ledger.persistence_failed`

Telemetry sinks are isolated so logging or metrics outages never fail a ledger write.
