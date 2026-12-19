# API key rotation: typed server actions

`packages/plan-dsl/API_key_rotation.ts` parses the rotation plan:

```
key sk_live_primary every=90d grace=7d max_active=2 scopes=payments:write,webhooks:write
```

`backend/src/events/API_key_rotation/index.ts` exposes three typed actions:

| Action | Input | Effect |
| --- | --- | --- |
| `api_key.rotate` | `keyId`, `rotationId`, optional `graceSeconds`, optional `scopes` | Creates a new key, moves the old key to `rotating` until `graceUntil` |
| `api_key.complete_rotation` | `keyId` | Retires the old rotating key early |
| `api_key.revoke` | `keyId`, `reason` | Revokes a key immediately (idempotent) |

`createApiKeyRotationActions({ store, pepper, now, events }).execute(action, input, { tenantId, actorId })`
dispatches by action name.

Security rules:

- Raw key material is 256 random bits, returned once by `rotate` and stored only
  as `SHA-256(pepper + ":" + rawKey)` in `keyHash`.
- Replaying a `rotationId` fails with `ROTATION_EXISTS`, so a retry cannot mint
  a second key.
- New scopes must be a subset of the old key scopes (`SCOPE_ESCALATION`).
- Tenant ownership and key status are checked (`TENANT_MISMATCH`,
  `KEY_NOT_FOUND`, `KEY_REVOKED`, `ROTATING_KEY_CANNOT_ROTATE`).
- `pepper` (or `API_KEY_HASH_PEPPER`) must be at least 16 characters.
- Events: `api_key_rotation.rotated`, `api_key_rotation.completed`,
  `api_key_rotation.revoked`, `api_key_rotation.denied`, with counters.
- `API_KEY_ROTATION_HTTP_STATUS` maps each error code to an HTTP status.

Tests: `backend/src/events/API_key_rotation/index.test.ts` and
`packages/plan-dsl/API_key_rotation.test.ts`.
