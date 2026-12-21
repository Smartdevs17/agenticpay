# Merchant dashboard metric

Typed actions for the main dashboard's numbers: project counts, total earnings,
pending payments, recent activity and monthly revenue. The backend is the source
of truth and returns exact amounts per currency. See [Callers](#callers) for who
uses it. Introduced in #1793.

## Request flow

```
client ──POST──▶ edge worker ──POST──▶ backend ──SQL──▶ Postgres
                             (mTLS, X-Trace-Id)
```

1. A client calls `POST /api/v1/merchant-dashboard-metric` with the user's
   bearer token.
2. The edge worker (`workers/src/handlers/merchant_dashboard_metric.ts`) rejects
   bad requests before they reach the backend: wrong method, bodies over 8 KiB,
   non-JSON, or anything the shared contract refuses. Valid requests are forwarded
   with defaults applied, the caller's `Authorization` header and IP address (for
   the backend's IP allowlist) and an `X-Trace-Id`.
3. The backend router authenticates the caller, validates the body again against
   the same contract, and runs the action for the caller's merchant.

When a client calls the backend directly (local development), step 2 is
skipped; the backend's own validation gives the same 400 responses.
A body the app's JSON parser can't read is rejected before authentication.

The edge and the backend both import [`contract.ts`](contract.ts) (Zod schemas,
limits and result types), so a contract change is a compile error in both.

## Actions

| Action             | Input                                | Result                                     |
| ------------------ | ------------------------------------ | ------------------------------------------ |
| `getSummary`       | none                                 | project counts, earnings, pending payments, last 5 payments |
| `getRevenueSeries` | `months`: integer 1–24, default 6    | revenue per currency for each month        |

Unknown keys are rejected. Successful responses are `{ "data": <result> }`.

```http
POST /api/v1/merchant-dashboard-metric
Authorization: Bearer <token>
Content-Type: application/json

{ "action": "getRevenueSeries", "months": 3 }
```

```json
{
  "data": {
    "status": "ready",
    "timeZone": "Europe/Berlin",
    "months": [
      { "month": "2026-10", "revenue": [{ "currency": "USDC", "amount": "0.00000000" }, { "currency": "XLM", "amount": "120.50000000" }] },
      { "month": "2026-11", "revenue": [{ "currency": "USDC", "amount": "40.00000000" }, { "currency": "XLM", "amount": "0.00000000" }] },
      { "month": "2026-12", "revenue": [{ "currency": "USDC", "amount": "0.00000000" }, { "currency": "XLM", "amount": "15.25000000" }] }
    ]
  }
}
```

A user with no linked wallet gets `{ "data": { "status": "wallet_not_linked" } }`
from either action. That is a normal 200 result, not an error.

## Callers

Nothing in this repo calls the route yet. The dashboard pages still read the
connected wallet's on-chain projects, and no sign-in issues a token this route
accepts. It needs a JWT from `backend/src/auth/jwt.ts`, but the OAuth callback
hands the browser a SHA-256 hash (`createOAuthSessionToken`), and neither
`oauthRouter` nor `tokenRefreshRouter` is mounted in `backend/src/index.ts`.

## Glossary

- **Merchant**: the signed-in user's `User.walletAddress`, looked up by user id
  and tenant together. Every query is bounded by that tenant.
- **Involved project**: a project in the tenant, not soft-deleted, where the
  merchant is the client or the freelancer. Addresses match case-insensitively.
- **Active**: `draft`, `active` or `disputed`. **Completed**: `completed`.
  `cancelled` projects are ignored.
- **Total earnings** (project-based): per currency, the sum of `totalAmount` over
  completed projects where the merchant is the freelancer.
- **Pending payments** (project-based): the same sum over active projects.
- **Revenue** (payment-based): per currency and month, the sum of completed,
  non-deleted payments whose `toAddress` is the merchant. Refund rows are left
  out, as in the merchant settlement report. Months follow `User.timezone`; an
  invalid timezone, a bare offset such as `+05:30` or an abbreviation such as
  `IST` falls back to UTC with a warning log.
  The window is the current month plus the `months - 1` before it. Every currency
  seen in the window appears in every month, zero-filled.
- **Recent activity**: the 5 newest completed payments to the merchant, refunds
  left out.

Money is grouped by currency and never converted. Amounts are exact decimal
strings with 8 places (`numeric(20,8)`). Postgres sums revenue as `numeric` and
`money.ts` sums projects as fixed-point integers, so no digit is lost.

Only Prisma rows count. Projects that exist on chain but were never written to
the `projects` table do not appear, so a merchant can see empty states while
having on-chain activity.

## Failures

Errors use the standard envelope
`{ "error": { "code", "message", "status", "details"?, "requestId"? } }`.

| Status | Code                     | Where   | When |
| ------ | ------------------------ | ------- | ---- |
| 400    | `ERR_VALIDATION_FAILED`  | edge, backend | body is not JSON or fails the contract; `details` lists `{ path, message }` |
| 401    | `ERR_AUTH_UNAUTHENTICATED` | edge, backend | missing, expired, revoked or invalid credentials |
| 404    | `ERR_RESOURCE_NOT_FOUND` | backend | no user with the caller's id in the caller's tenant |
| 405    | `ERR_VALIDATION_FAILED`  | edge    | method other than POST (`Allow: POST`) |
| 413    | `ERR_VALIDATION_FAILED`  | edge, backend | body over 8 KiB at the edge, over the JSON parser's 100 KiB at the backend |
| 429    | `ERR_RATE_LIMIT_EXCEEDED` | edge   | worker rate limit hit |
| 500    | `ERR_INTERNAL`           | backend | database or other unexpected failure, or the token could not be checked |
| 502    | `ERR_INTERNAL`           | edge    | backend unreachable |
| 504    | `ERR_INTERNAL`           | edge    | backend slower than 5 s |

Codes come from the shared registry (`@agenticpay/error-codes`); use `status` to
tell apart errors that share one.

Errors from the edge handler and the backend carry the trace ID as `requestId`,
and every response from the handler is `Cache-Control: no-store`. The edge 401 and 429 come from the
worker's auth and rate-limit checks, which run before the handler, so they have
no trace ID and no handler log line. Bodies over 1 MiB that reach the backend
are refused by the app-wide size limit with its own 413 body, before this module.

## Observability

**Edge**: one JSON log line per request:

```json
{ "event": "merchant_dashboard_metric.action", "action": "getSummary", "outcome": "ok", "status": 200, "durationMs": 41, "traceId": "8c1f…" }
```

`outcome` is `ok` (logged with `console.info`), `invalid` (`console.warn`),
`upstream_error` or `timeout` (`console.error`). The trace ID is the
`cf-ray` header or a fresh UUID; it is returned as `X-Trace-Id` and forwarded to
the backend.

**Backend**: logger `merchant-dashboard-metric`. The app's correlation
middleware stamps every line with the incoming `traceId`, so edge and backend
lines join on it. Served requests log at `info`; unauthenticated
requests, invalid or unreadable bodies and unknown users log at `warn`; failures log at `error` with the error's name,
message and stack under `err`.

| Metric (Datadog)                        | Type         | Tags              |
| --------------------------------------- | ------------ | ----------------- |
| `merchant_dashboard_metric.requests`    | counter      | `action`, `outcome` (`ready`, `wallet_not_linked`, `invalid`, `unauthenticated`, `not_found`, `error`) |
| `merchant_dashboard_metric.duration_ms` | distribution | `action`          |

The module's own log fields and metric tags never include wallet addresses,
amounts, user ids or tenant ids.

## Database

The queries are plain SQL in [`repository.ts`](repository.ts), which also sums
revenue per month and currency; the other business rules live in TypeScript
([`rules.ts`](rules.ts), [`service.ts`](service.ts)).
Migration `20261219000000_merchant_dashboard_metric` adds the indexes they rely on:

- `projects_tenant_freelancer_lower_idx` on `(tenant_id, lower(freelancer_address))`
- `projects_tenant_client_lower_idx` on `(tenant_id, lower(client_address))`
- `payments_tenant_recipient_completed_idx` on `(tenant_id, lower(to_address), created_at)`

The project indexes are partial on `deleted_at IS NULL`; the payments index also
requires `status = 'completed'`. Prisma's schema language cannot express
expression or partial indexes, and `prisma migrate diff` does not report them, so
they exist only in the migration. If you change a `lower(...)` expression or a
filter in `repository.ts`, change the index with it. `down.sql` drops all three.

The migration blocks writes to `projects` and `payments` while each index builds.
If those tables are large, first create the same indexes by hand with
`CREATE INDEX CONCURRENTLY`; the migration then skips the ones that exist.

## Tests

```bash
make test-merchant-dashboard-metric
```

That runs the backend module tests and the edge tests for the handler, the
worker routing and the response headers. The `merchant-dashboard-metric` CI job
runs the same target. The tests check the text and bound values of the SQL in
`repository.ts` but do not execute it, so run any change to it against a real
Postgres by hand.

## Runbook

**A request fails.**
Take the `requestId` from the error body, or the `X-Trace-Id` response header:
it is the `traceId`. Find the edge log line by it.

- `outcome: "timeout"` (504): the backend took over 5 s. Check
  `merchant_dashboard_metric.duration_ms` and whether the migration's indexes
  exist (`\di *_lower_idx` and `\di payments_tenant_recipient_completed_idx`).
  Without them the queries fall back to sequential scans.
- `outcome: "upstream_error"` with status 502: the worker could not reach the
  backend. Check `API_BASE_URL` and the `BACKEND_MTLS` binding.
- `outcome: "upstream_error"` with status 500: look for
  `Merchant dashboard metric failed` in the backend logs with the same `traceId`;
  `err.message` has the database error.
- Status 401 from the backend: `reason` on its
  `Unauthenticated merchant dashboard metric request` log line says why. The edge
  does not check signatures or revocation, so those tokens are refused here.
- Status 404: the token's user id and tenant do not match a user row, typically a
  deleted user or a token from another tenant.

**Numbers look wrong or empty.**
Every figure comes from the `projects` and `payments` tables, so check the rows
first: wallet set on the user, addresses on the projects and payments, payment
status `completed` and type not `refund`, `deleted_at` null. A spike of `outcome:wallet_not_linked` on
`merchant_dashboard_metric.requests` means users without `walletAddress`.

**Revenue lands in the wrong month.**
Months follow `User.timezone`. Look for `Invalid user timezone, using UTC` in the
backend logs.

## Code map

| File | Role |
| ---- | ---- |
| `contract.ts` | Zod schemas, limits and result types shared by the edge and the backend |
| `router.ts` | Express route: auth, validation, error envelope, logs and metrics; plus the handlers for auth errors and unreadable bodies |
| `service.ts` | Resolves the merchant and runs an action |
| `rules.ts` | Status groups, project sums, month window and zero-filling |
| `money.ts` | Fixed-point decimal arithmetic and per-currency totals |
| `repository.ts` | SQL queries, including monthly revenue sums |
| `index.ts` | Wires the router to Prisma, the logger and Datadog |
