# Session refresh with webhook fan-out

Swaps a refresh token for a new pair of tokens and tells the tenant's webhook
endpoint about it. Introduced in #1754.

```
client ──POST──▶ edge job ──POST──▶ backend /auth/refresh ──▶ Postgres
                    │
                    └─ store event in KV ──POST──▶ backend /webhooks/events ──▶ merchant
                              ▲
                              └── cron, every 5 minutes, sends what is left
```

The backend is the only place that rotates tokens
(`backend/src/auth/token-rotation.ts`), because KV has no atomic update and two
workers could both succeed. The job calls it once per request, never retries a
rotation, and sends a webhook only after the backend has saved the result.

## Request

```http
POST /api/v1/auth/refresh
Content-Type: application/json

{ "refreshToken": "<64 hex characters>" }
```

No access token is needed: clients refresh because theirs has expired.

```json
{
  "accessToken": "…",
  "accessTokenExpiresAt": "2026-12-21T00:15:00.000Z",
  "refreshToken": "…",
  "refreshTokenExpiresAt": "2026-12-28T00:00:00.000Z"
}
```

Each refresh token works once. Store the new one before using it.

Errors use the standard envelope. Refusals carry the reason in `error.details.reason`.

| Status | Reason | Meaning | What the client should do |
| ------ | ------ | ------- | ------------------------- |
| 400, 413 | – | malformed or oversized body | fix the request |
| 401 | `not_found`, `expired`, `revoked` | the token can't be used | sign in again |
| 401 | `family_compromised` | a used token came back later; the session is ended | sign in again |
| 409 | `already_rotated` | the token was used less than 10 seconds ago, e.g. by another tab | use the tokens that request stored; if there are none, sign in again |
| 405 | – | method other than POST | use POST |
| 403 | – | the client's address is not on the backend's IP allowlist | none |
| 429 | – | rate limited | wait `error.retryAfter` seconds |
| 500, 502, 504 | – | the edge's KV store is down, or the backend is unreachable, failing or slower than 5 s | retry once, right away: the token may already be spent, and after 10 seconds a retry counts as reuse |

Two simultaneous requests with one token never both succeed: the backend claims
the token and creates its successor in one transaction, and the loser gets 409.

The 10 seconds are a trade-off. Without them, two open tabs or a quick retry would
sign the user out. With them, a thief who uses a stolen token first keeps the
session if the user's own attempt follows within 10 seconds, and no event is sent.

## Events

| Type | Sent when |
| ---- | --------- |
| `session.refreshed` | the backend saved a new token pair |
| `session.compromised` | a used refresh token came back after the 10 seconds and this ended a live session; once per session |

Expired, revoked and unknown tokens send nothing, nor does reuse after the session
has expired. The merchant receives:

```json
{
  "eventId": "whev_…",
  "merchantId": "<tenantId>",
  "type": "session.refreshed",
  "payload": {
    "id": "5f0c…",
    "occurredAt": "2026-12-21T00:00:00.000Z",
    "familyId": "…",
    "userId": "…",
    "tenantId": "…"
  },
  "createdAt": "…"
}
```

`familyId` names one sign-in and stays the same across its refreshes. Events never
contain tokens.

**Receivers should drop repeats by `payload.id`**, also sent as
`X-Webhook-Idempotency-Key`. It is the same on every retry; `eventId` is not.

Signing, delivery to the merchant's URL and its retries belong to the existing
sender (`backend/src/services/webhooks.ts`), which supports one endpoint per
merchant.

## Delivery

A webhook problem never fails or delays a refresh: the old token is already
spent, so an error would sign the user out.

1. The event is stored in the `EDGE_CACHE` KV namespace under
   `session-refresh:event:` for 3 days, then sent once the response is on its way.
2. An accepted event, a duplicate, a merchant without an endpoint (409) and a
   rejected event (400) are final: the stored copy is removed.
3. Anything else leaves it stored: a network error, a timeout or any other
   status, such as 401 for an expired service key. The `session-event-retry` job
   sends up to 10 stored events per run, oldest first. The limit is low because the
   backend allows 100 requests per 15 minutes per IP, and refreshes count too.

An event can be lost before the sender accepts it: if KV and the first send both
fail, if it is still unsent after 3 days, if the worker stops before storing it, or
if the backend acts but its reply never reaches the worker. The cron clears about
120 events an hour, so a very large backlog can expire. `session.compromised` is
also lost if the database fails while the backend is ending the session.

The sender keeps accepted events and registered endpoints in memory, so a backend
restart loses both. Undelivered events are gone, and until a merchant registers
its endpoint again, its events are dropped as `no_endpoint`.

## Configuration

No new settings. The job uses `API_BASE_URL`, `BACKEND_MTLS` and `EDGE_CACHE`, and the
service token scopes the edge proxy already has. If the backend's IP allowlist
is on, it must include the worker's address, or webhooks wait until they expire.

Run the backend with `SERVICE_AUTH_MODE=enforce` so that only the edge can call its
refresh route. In the default `optional` mode a direct call is only logged: it
refreshes the session but sends no webhook. Set up the worker's key and certificate
first, in the order given in [service tokens](../../../../docs/security/service-tokens.md#rollout);
without them, `enforce` makes every refresh answer 502.

The backend allows 100 requests per 15 minutes per IP and sees the worker's
address, not the client's. A refresh and its webhook use two, so clients behind one
worker address share at most 50 refreshes in that time, and fewer when other API
calls go through the same worker.

Migration `20261221000000_refresh_tokens` creates the `refresh_tokens` table;
`down.sql` drops it, which signs everyone out.

Only `/refresh` is mounted. `/login`, `/revoke`, `/revoke-all` and `/sessions` in the
same file stay unmounted because `/login` and `/revoke-all` accept an unverified
`x-user-id` header. Until a sign-in issues these tokens with `issueTokenFamily`,
every refresh answers `not_found`.

## Observability

Edge logs are one JSON object per line and carry no tokens or user, tenant or
family ids. `traceId` is the `cf-ray` header or a fresh UUID; it is returned as
`X-Trace-Id`, sent as `requestId` in errors, and forwarded to the backend.

| `event` | Fields |
| ------- | ------ |
| `session_refresh.request` | `outcome` (`refreshed`, `invalid`, a refusal reason, `refused`, `upstream_error`, `timeout`), `status`, `durationMs`, `traceId` |
| `session_refresh.webhook` | `type`, `eventId`, `outcome` (`accepted`, `duplicate`, `no_endpoint`, `rejected`, `retry`), `status`, `attempt`, `traceId` |
| `session_refresh.event_store` | `outcome: "error"`, `eventId`, `error`, `traceId` |
| `session_refresh.retry_run` | `found`, `sent`, `noEndpoint`, `dropped`, `waiting`, `more` |

The backend counts `session_refresh.rotations` in Datadog, tagged with `outcome`,
and audits `token.rotated` and `token.family_revoked`.

## Runbook

- **Webhooks are missing.** Find the first `session_refresh.webhook` line by the
  request's `traceId`, then follow its `eventId`: each cron run has its own `traceId`.
  `no_endpoint`: the tenant has no enabled endpoint, or the backend restarted since
  it was registered. `accepted`: look in the
  sender's deliveries (`GET /api/v1/webhooks/deliveries`). `retry`: the sender did
  not take it and the cron keeps trying; `status` 401 or 403 means the service key
  or the IP allowlist needs fixing. `rejected`: the sender refused the event and it
  was dropped.
- **`waiting` keeps growing, or `more` is true.** The sender is down or slow. Events
  expire 3 days after they were stored.
- **`family_compromised` rises.** Either stolen tokens are being replayed, or a
  client keeps using old refresh tokens instead of storing the new ones.
- **`already_rotated` rises.** A client refreshes from several tabs at once.

## Tests

`make test-session-refresh` runs the contract, job and routing tests, the rotation
tests, and an end-to-end test of this job against the real backend routes. The
`session-refresh` CI job runs the same target. The database is faked in all of them.
