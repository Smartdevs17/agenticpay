# Credential vault entry (behind a feature flag)

Issue #1749. Operators can enter a provider credential (a Stripe secret key, a
webhook signing secret, an OAuth client secret, ...) into the encrypted
provider credential vault (`backend/src/services/provider-credentials.ts`)
through one validated endpoint. The endpoint is rolled out behind the
`credential-vault-entry` feature flag.

- Contract (this package): `parseCredentialVaultEntryRequest`,
  `parseIdempotencyKey`, `describeCredentialVaultEntry`, the request, receipt
  and availability types, error codes and their HTTP statuses. It has no
  dependencies, so clients can validate a form with the same rules.
- Backend: `backend/src/middleware/credential_vault_entry.ts`, mounted at
  `/api/v1/credential-vault` in `backend/src/index.ts`.
- Edge: `workers/src/handlers/credential_vault_entry/index.ts` forwards the
  authenticated bearer token, `Idempotency-Key` and request id to the backend.
  The edge and backend both mark vault responses `Cache-Control: no-store`.
  Browser preflight permits the required `Idempotency-Key` and optional
  `X-Request-Id` headers.

## Endpoints

| Method | Path | Needs |
| --- | --- | --- |
| `GET` | `/api/v1/credential-vault/availability` | a signed-in principal |
| `POST` | `/api/v1/credential-vault/entries` | signed-in, flag on, `admin` or `owner`, `Idempotency-Key` |

`GET /availability` returns `{ data: { enabled, flag: "credential-vault-entry" } }`
so a client can decide whether to show the entry form.

`POST /entries` body:

```json
{ "provider": "stripe", "name": "secret_key", "kind": "secret_key", "value": "sk_live_...", "ttlDays": 90 }
```

- `provider`, `name`: 1-64 lower-case letters, digits, `_` or `-`.
- `kind`: `secret_key`, `publishable_key`, `webhook_signing_secret`,
  `oauth_client_secret` or `api_token`.
- `value`: 8-8192 printable characters with no spaces. Leading or trailing
  whitespace is refused (`VALUE_HAS_WHITESPACE`) because it is almost always
  a paste error.
- `ttlDays`: 1-365, default 90.
- Unknown fields are refused, so a secret cannot ride along in another field.

`201` returns the receipt `{ id, provider, name, kind, version, storedAt,
expiresAt, enteredBy, replayed }`. The value is never returned, logged or
echoed in an error.

## Rollout

The flag is defined in `backend/src/config/featureFlags.ts` with strategy
`none`, so the endpoint is off until it is turned on:

- `FEATURE_CREDENTIAL_VAULT_ENTRY=true` for everyone, or `=10%` for a
  hash-stable share of principals.
- A runtime allowlist override (`featureFlags.override('credential-vault-entry',
  { allowlist: ['user_1'] })`, or the flags admin API).

The flag is evaluated with the authenticated principal id, never a header
the client controls, so a caller cannot choose its rollout bucket or claim an
allowlisted id. When the flag is off the entry endpoint answers
`403 FEATURE_DISABLED` (same code as `requireFlag`) and nothing is written.
To roll back, set the variable to `false` or remove the override.

## Idempotency

`Idempotency-Key` (16-128 characters of `A-Z a-z 0-9 _ -`) is required. Keys
are scoped to the principal and kept for 24 hours.

- Same key, same body: `200` with the original receipt and `replayed: true`.
  The vault is not written again, so the version does not move.
- Same key, different body: `409 IDEMPOTENCY_KEY_REUSED`.
- If the vault write fails (`503 VAULT_UNAVAILABLE`) nothing is recorded, so
  the client retries with the same key.

The request fingerprint kept for this check is an HMAC with a per-process
random key, so memory never holds a plain hash of a secret.

## Errors

`{ error: { code, message, status, field? } }` with `INVALID_ENTRY` (400),
`UNKNOWN_FIELD` (400), `INVALID_PROVIDER`, `INVALID_NAME`, `INVALID_KIND`,
`INVALID_VALUE`, `VALUE_HAS_WHITESPACE`, `INVALID_TTL` (422),
`IDEMPOTENCY_KEY_REQUIRED` (400), `IDEMPOTENCY_KEY_REUSED` (409),
`AUTH_REQUIRED` (401), `FORBIDDEN` / `FEATURE_DISABLED` (403) and
`VAULT_UNAVAILABLE` (503).

## Observability

`credential_vault_entry.*` JSON lines through the backend logger, with
counters per event and reason: `availability`, `flag_denied`, `forbidden`,
`unauthenticated`, `stored`, `replayed`, `rejected` (with the error code) and
`failed`. They carry the principal id, request id and the entry's provider,
name and kind. The vault itself also writes `provider_credential.create` /
`update` to the audit trail.

## Tests

- `packages/payment-types/credential_vault_entry/index.test.ts`
- `backend/src/middleware/__tests__/credential_vault_entry.test.ts`
- `workers/src/handlers/credential_vault_entry/index.test.ts`
- `workers/src/index.test.ts` (edge routing and CORS preflight)

Run the focused suites with `make test-credential-vault-entry`.
