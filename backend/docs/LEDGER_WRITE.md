# Ledger write replay guard

Ledger writes are bound to a single-use, server-issued nonce. A captured or
retried request can never append a second entry, and a nonce issued to one
principal cannot be spent by another.

Code: `backend/src/services/ledger_write.ts` (service),
`backend/src/routes/ledger-write.ts` (HTTP), and
`developer-portal/components/ledger_write.ts` (portal client).

## Protocol

1. `POST /api/v1/ledger/nonces` (authenticated, no body) returns `201` with
   `{ nonce, expiresAt }`. The nonce is 256 random bits in base64url form
   (43 characters). It lives for 2 minutes, and a principal can hold at most
   16 unspent nonces at once.
2. `POST /api/v1/ledger/entries` (authenticated, JSON body up to 4 KB)
   returns `201` with the stored entry:

   ```json
   {
     "nonce": "<from step 1>",
     "accountId": "acct_123",
     "direction": "debit",
     "amountMinor": "1250",
     "currency": "USDC",
     "reference": "invoice 42"
   }
   ```

The service validates the body before it touches the nonce, so a malformed
request does not burn it. Unknown keys are rejected. Amounts are positive
integer strings in minor units, up to the i64 maximum. References are 1 to 128
printable characters; control and bidi characters are rejected.

Once spent, a nonce is kept as a tombstone until it expires. The tombstone
records the principal and a SHA-256 digest of the canonical payload:

| Situation | Result |
| --- | --- |
| Same nonce, same payload (a client retry) | `409 NONCE_REPLAYED` with the original `entryId`, so the client can treat it as success |
| Same nonce, different payload | `409 NONCE_REPLAYED`, no `entryId` |
| Nonce issued to another principal | `403 NONCE_PRINCIPAL_MISMATCH`, and the nonce is burned |
| Ledger store throws | `503 LEDGER_UNAVAILABLE`, and the nonce is burned (fetch a new one) |

The portal client fetches a fresh nonce and retries once on `NONCE_UNKNOWN` or
`NONCE_EXPIRED`. It returns `{ status: 'already-written', entryId }` when a
replay carries an `entryId`.

## Error codes

| Code | Status |
| --- | --- |
| `UNAUTHENTICATED` | 401 |
| `INVALID_REQUEST` | 400 (413 when the body is over 4 KB) |
| `NONCE_LIMIT` | 429 |
| `NONCE_UNKNOWN`, `NONCE_EXPIRED`, `NONCE_REPLAYED` | 409 |
| `NONCE_PRINCIPAL_MISMATCH` | 403 |
| `LEDGER_UNAVAILABLE` | 503 |

All responses carry `Cache-Control: no-store`.

## Observability

Every outcome writes one JSON log line (`service: "ledger-write"`) and bumps
a counter that `LedgerWriteService.snapshot()` exposes:

- `ledger_write.nonce_issued`
- `ledger_write.nonce_limited`
- `ledger_write.written`
- `ledger_write.replay_blocked.duplicate` and `ledger_write.replay_blocked.payload_mismatch`
- `ledger_write.rejected.<CODE>`
- `ledger_write.failed.LEDGER_UNAVAILABLE`

Alert on any sustained `replay_blocked.payload_mismatch` or
`rejected.NONCE_PRINCIPAL_MISMATCH`. Both mean someone is reusing a nonce
they did not get for that payload.

## Deployment note

`InMemoryNonceStore` and `InMemoryLedgerStore` are the defaults, and they only
hold for a single instance. Before running more than one replica, implement
the `NonceStore` interface on a shared store with atomic consume (for example
Redis `SET NX`, or a row lock). The service relies on `consume` being atomic.

## Tests

`make test-hardening` runs `src/services/__tests__/ledger_write.test.ts`
(including payload fuzzing) and `src/routes/__tests__/ledger-write.test.ts`
(over real HTTP).
