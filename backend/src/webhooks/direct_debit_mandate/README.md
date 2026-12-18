# Direct debit mandates: audit trail and abuse-report intake

This module handles signed provider webhooks that create, activate, cancel or
dispute direct debit mandates and request debits against them. It writes a
hash-chained audit log, takes public abuse reports, and serves an audit feed
that the edge worker re-verifies every five minutes
(`workers/src/jobs/direct_debit_mandate.ts`).

Mounted at `/api/v1/direct-debit`, before the global JSON parser.

## Configuration

| Variable | Meaning |
| --- | --- |
| `DIRECT_DEBIT_WEBHOOK_SECRETS` | Comma-separated HMAC secrets, each at least 32 characters, newest first. Unset means every webhook gets `503 WEBHOOK_UNCONFIGURED` |
| `DIRECT_DEBIT_ABUSE_FINGERPRINT_SECRET` | At least 32 characters. Keys the hash of reporter addresses. Unset means the intake returns `503 ABUSE_INTAKE_UNAVAILABLE` |
| `SERVICE_TOKEN_KEYS` | The edge worker's key must allow the scope `edge:direct-debit-audit` |

## Endpoints

### `POST /webhooks`: signed provider events

The provider signs each delivery with
`x-direct-debit-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
Deliveries more than 300 s old are refused. While secrets rotate, several
`v1=` values and several configured secrets are accepted.

| `type` | `data` | Effect |
| --- | --- | --- |
| `mandate.created` | `mandateId, reference, merchantId, currency, maxAmountMinor` (string) | New `pending` mandate |
| `mandate.activated` | `mandateId` | `pending` → `active` |
| `mandate.cancelled` | `mandateId` | Any non-terminal state → `cancelled` |
| `mandate.disputed` | `mandateId` | Bank indemnity claim: suspends the mandate at once |
| `debit.requested` | `debitId, mandateId, amountMinor, currency` | Accepted only if the mandate is `active`, the currency matches and the amount is within the cap |

Responses: `200` when applied, `401` for a bad signature, `400` for an
invalid event, `404` for an unknown mandate, `409` for an illegal transition
or a refused debit (with `error.code`), and `422` for invalid fields.

Each event id is processed once. A retry gets the **original** response,
marked with `Idempotent-Replayed: true`, so a retried refusal never turns into
an acceptance.

### `POST /abuse-reports`: public intake

```json
{ "mandateReference": "REF-1", "category": "unauthorized_debit", "description": "optional, ≤ 2000 chars" }
```

`category` is one of `unauthorized_debit`, `amount_mismatch`,
`unknown_merchant` or `other`.

- The answer is `202 { data: { reportId, status: "received" } }` for both
  known and unknown references, and for duplicates. The endpoint cannot be
  used to discover which mandates exist.
- Reporters are identified only by an HMAC of their address. The same reporter
  counts once per mandate, and may file at most 5 reports per hour (after
  that, `429` with `Retry-After`).
- When 3 distinct reporters have reported an `active` mandate, it moves to
  `under_review`, and new debits are refused until an operator acts.
- Descriptions are kept for operators. They are never logged and never
  written to the audit chain.

### `GET /audit?after=<seq>&limit=<n>`: audit feed (edge only)

Requires a service token with `edge:direct-debit-audit`. It returns
`{ entries, anchor, head, size }`. Each entry looks like this:

```
{ seq, at, mandateId, action, actor, detail, prevHash, hash }
hash = sha256_hex(JSON.stringify(entry without hash, [seq, at, mandateId, action, actor, detail, prevHash, ...sorted detail keys]))
```

The first entry has `prevHash` set to 64 zeros. `verifyAuditChain(entries, anchor)`
checks the chain in the backend, and the worker repeats the check with Web Crypto.

## Storage

`MandateRegistry`, `MandateAuditLog` and `AbuseReportIntake` keep their state
in process memory, like the other first-stage webhook modules. The registry is
built so that a database-backed store can replace it without changing the
state machine. Do that before you run more than one backend instance: until
then, each instance has its own chain.

## Mandate states

| From | To | Allowed actors |
| --- | --- | --- |
| `pending` | `active` | provider |
| `active` | `under_review` | system (abuse threshold), operator |
| `active`, `under_review` | `suspended` | provider (dispute), system, operator |
| `suspended`, `under_review` | `active` (reinstate) | operator only |
| any non-terminal state | `cancelled` | provider, operator |

An illegal transition is refused and recorded as `mandate.transition_rejected`.

## Operator runbook

**A mandate moved to `under_review`** (the log shows `direct debit mandate
moved to review after abuse reports`):

1. Read `intake.reportsFor(mandateId)` and the mandate's audit entries.
2. Contact the merchant for proof of authorisation, such as the signed
   mandate or the confirmation email.
3. If the proof is valid, run
   `registry.transition(id, 'reinstate', 'operator', Date.now(), { ticket })`.
   Otherwise run `'cancel'` and refund the debits listed in the audit
   (`debit.accepted`).
4. The worker raises `review_overdue` after 48 h in review.

**The edge audit raised `chain_broken`, `debit_on_inactive_mandate` or
`debit_over_cap`**: treat it as an incident. The worker's checkpoint stops
before the first bad entry and alerts on every run until the cause is found.
Compare that entry with the database and deployment logs before you change
anything.

**`rejected_debit_burst`**: a merchant integration keeps sending debits that
are refused. Check its mandate caps and currency. If the debits are probing,
suspend the merchant.

## Metrics

`createDirectDebitMandateRouter()` returns `metrics` with these counters:
received, rejected signatures by reason, duplicates, invalid, applied by type
and refused by code. `registry.metrics` holds transitions and debits, and
`intake.metrics` holds accepted, duplicate, rate-limited, unknown-reference and
escalation counts. Logs use the `direct-debit-mandate` module logger.

## Tests

```sh
make test-direct-debit-mandate
```
