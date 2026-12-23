# Signed quota snapshots with audit trail

Issue #1742. A quota snapshot records a tenant's weekly quota usage for every
API key at one point in time. Each snapshot is appended to a hash-chained audit
trail and signed with an HMAC-SHA256 key, so edited, missing, reordered or
forged snapshots are detected during verification.

- Shared types and constants: `packages/payment-types/quota_snapshot.ts`
- Signing, verification and the trail: `contracts/receipt_chain/quota_snapshot/index.ts`
- Tests: `contracts/receipt_chain/quota_snapshot/index.test.ts`

## Snapshot

```json
{
  "format": "agenticpay.quota-snapshot.v1",
  "tenantId": "tenant-1",
  "sequence": 0,
  "capturedAt": 1770206400,
  "weekStart": "2026-02-02T00:00:00.000Z",
  "resetsAt": "2026-02-09T00:00:00.000Z",
  "keys": [
    { "keyId": "key-a", "cap": 10, "used": 10, "remaining": 0 },
    { "keyId": "key-b", "cap": 100, "used": 25, "remaining": 75 }
  ]
}
```

- `tenantId` and `keyId` use the shared identifier format (1-128 characters of
  letters, digits, `.`, `_`, `:` or `-`, starting with a letter or digit).
- `cap` is a positive integer, `used` is an integer from 0 to `cap`, and
  `remaining` must equal `cap - used`. Tampering with one field is detected
  even when the snapshot is re-signed only by the key holder.
- `weekStart` and `resetsAt` are canonical ISO 8601 timestamps with
  `resetsAt > weekStart`. `capturedAt` is in unix seconds and must fall inside
  `[weekStart, resetsAt)`.
- A snapshot has 1 to 1000 unique keys. Keys are sorted by `keyId` in the
  canonical form, so input order does not change the digest.
- Unknown fields are refused, so nothing unsigned rides along.

## Audit entry

```json
{
  "snapshot": { "...": "see above" },
  "previousDigest": "0000000000000000000000000000000000000000000000000000000000000000",
  "digest": "<sha256 hex>",
  "kid": "2026-q1",
  "signature": "<hmac-sha256 hex>"
}
```

- `digest` is SHA-256 over
  `QUOTA_SNAPSHOT_DIGEST_CONTEXT + previousDigest + "\n" + canonicalQuotaSnapshot(snapshot)`.
  The genesis snapshot uses `QUOTA_SNAPSHOT_GENESIS_DIGEST` (`"0"` repeated 64
  times) and `sequence: 0`.
- `signature` is HMAC-SHA256 over
  `QUOTA_SNAPSHOT_SIGNING_CONTEXT + digest`, lowercase hex.
- Signing happens before an entry is kept. If signing fails, the trail does
  not advance.

## Usage

```ts
import {
  QuotaSnapshotAuditTrail,
  parseQuotaSnapshotKeyRing,
  verifyQuotaSnapshotAuditTrail,
} from './index';

const ring = await parseQuotaSnapshotKeyRing({
  QUOTA_SNAPSHOT_KEYS: process.env.QUOTA_SNAPSHOT_KEYS,
  QUOTA_SNAPSHOT_ACTIVE_KID: process.env.QUOTA_SNAPSHOT_ACTIVE_KID,
});
const trail = new QuotaSnapshotAuditTrail({ ring, tenantId: 'tenant-1' });

const entry = await trail.append({
  capturedAt: Math.floor(Date.now() / 1000),
  weekStart,
  resetsAt,
  keys: usage.map(({ keyId, cap, used, remaining }) => ({ keyId, cap, used, remaining })),
});

// Verify the trail held in memory, or a batch loaded from storage.
const result = await trail.verify();
const fromStorage = await verifyQuotaSnapshotAuditTrail(storedEntries, ring, {
  expectedTenantId: 'tenant-1',
  revokedKids,
});
```

`append({ capturedAt?, weekStart, resetsAt, keys })` serialises concurrent
calls, so the chain keeps consecutive sequence numbers. It defaults `capturedAt`
from `now`, which tests can inject. It refuses a tenant change, a timestamp
that goes backwards or a tampered previous entry.

The functional API is available when a service stores each entry itself:
`parseQuotaSnapshotInput`, `parseQuotaSnapshot`, `parseQuotaSnapshotAuditEntry`,
`canonicalQuotaSnapshot`, `digestQuotaSnapshot`, `appendQuotaSnapshot` and
`verifyQuotaSnapshotAuditTrail`. To verify only a suffix after a persisted
head, pass `anchor: { digest, sequence, capturedAt? }`.

## Verification

`verifyQuotaSnapshotAuditTrail` returns
`{ ok: true, entries, headDigest, retiringKids }` or
`{ ok: false, brokenAt, code, message }`. `brokenAt` is the index of the first
failing entry. Checks run in this order:

| Check | `code` |
| --- | --- |
| Entry shape, snapshot values, window bounds | `MALFORMED`, `DUPLICATE_KEY`, `WINDOW_OUT_OF_RANGE` |
| Sequence is previous + 1 | `SEQUENCE_GAP` |
| `previousDigest` matches the previous digest | `CHAIN_BROKEN` |
| One tenant across the chain | `TENANT_MISMATCH` |
| `capturedAt` never goes backwards | `TIME_ROLLBACK` |
| Recomputed digest matches `digest` | `DIGEST_MISMATCH` |
| Kid is not revoked and exists in the ring | `RETIRED_KID`, `UNKNOWN_KID` |
| Signature verifies | `BAD_SIGNATURE` |

## Key ring and rotation

| Variable | Example | Meaning |
| --- | --- | --- |
| `QUOTA_SNAPSHOT_KEYS` | `2026-q1:<base64>,2026-q2:<base64>` | Every key still trusted to verify. Each secret is at least 32 random bytes, base64 encoded. |
| `QUOTA_SNAPSHOT_ACTIVE_KID` | `2026-q2` | The key new snapshots are signed with. Must appear in `QUOTA_SNAPSHOT_KEYS`. |

`parseQuotaSnapshotKeyRing` fails closed with `KEYRING_INVALID` and never
echoes a secret. Generate a secret with `openssl rand -base64 32`.

To rotate without an outage:

1. Add the new key to `QUOTA_SNAPSHOT_KEYS` and deploy every verifier.
2. Switch `QUOTA_SNAPSHOT_ACTIVE_KID` to the new kid and deploy signers. New
   entries use the new kid; `retiringKids` reports entries still using the old
   one.
3. Wait until every chain that should stay verifiable has been re-anchored or
   retired, then remove the old key and destroy its secret.

If a key leaks, pass its kid in `revokedKids`. Entries signed with it are
refused with `RETIRED_KID` even while it is still listed. Remove the key from
`QUOTA_SNAPSHOT_KEYS`, switch to a new active key and verify the affected
chains to find what was signed with the leaked key.

## Observability

`createQuotaSnapshotMetrics()` returns `{ signed, verified, rejected }` with
rejections counted by error code. `onEvent` receives:

- `quota_snapshot.signed` — tenant, sequence, `capturedAt`, kid and key count.
- `quota_snapshot.verified` — tenant, entry count, head digest and
  `retiringKids`.
- `quota_snapshot.rejected` — code and, when known, tenant.

Forward these to logs and metrics. Alert on any `quota_snapshot.rejected`
event and on a non-empty `retiringKids` for longer than the rotation window.

## Tests

```sh
make test-quota-snapshot
```
