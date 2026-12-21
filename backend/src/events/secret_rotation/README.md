# Secret rotation

`services/secret_rotation.ts` is a state machine; every move is listed in
`SECRET_ROTATION_TRANSITIONS` with the guards that must pass. This folder holds
the events it emits.

| Action | From | To | Extra guard |
| --- | --- | --- | --- |
| `stage` | `active` | `pending` | `rotationId` not used before |
| `promote` | `pending` | `overlap` | overlap between 0 and 7 days |
| `complete` | `overlap` | `active` | window over, or `force` with a `reason` |
| `abort` | `pending` | `active` | |
| `rollback` | `overlap` | `active` | window not over |
| `revoke` | `active`, `pending`, `overlap` | `revoked` | `reason` |

A refused move throws `SecretRotationError` (see
`SECRET_ROTATION_HTTP_STATUS`) and changes nothing.

- `register` and `stage` return the raw secret once. Only
  `HMAC-SHA-256(pepper, secret)` is stored; the pepper needs 16+ characters.
- `verify(name, candidate)` returns `current`, `previous` (only inside the
  overlap window) or `null`.
- Events: `secret_rotation.registered`, `.staged`, `.promoted`, `.completed`,
  `.aborted`, `.rolled_back`, `.revoked`, `.denied`, each with a counter.
- The default store is in memory; a production store must implement `insert`
  and `replace` atomically.
