# Merchant onboarding

Onboarding a merchant runs several steps against different systems. Each step
can fail on its own. A failed step does not undo or block the steps that do
not depend on it.

- Core rules: `ml-service/app/merchant_onboarding.ts` (`createMerchantOnboarding`)
- Portal endpoints and the concrete steps: `developer-portal/app/merchant_onboarding/handler.ts`
- Tests: `developer-portal/app/merchant_onboarding/merchant_onboarding.test.ts`

## Endpoints

| Endpoint | Gate | Body / query |
| --- | --- | --- |
| `POST /merchant_onboarding` | step-up WebAuthn | `{ "action": "start", "merchant": { merchantId, legalName, country, contactEmail, webhookUrl? } }` |
| `POST /merchant_onboarding` | step-up WebAuthn | `{ "action": "resume", "merchantId": "m_acme" }` |
| `GET /merchant_onboarding?merchantId=m_acme` | operator session | Current progress |

`country` is ISO 3166-1 alpha-2 and `webhookUrl` must be `https`. Unknown fields
are rejected. Bodies are limited to 4 KiB.

## Steps

| Step | Required | Depends on |
| --- | --- | --- |
| `profile` | yes | |
| `kyb_verification` | yes | `profile` (30 s timeout) |
| `payout_account` | yes | `kyb_verification` |
| `api_keys` | yes | `profile` |
| `webhook_endpoint` | no | `api_keys`. Not called when the merchant gave no `webhookUrl`. |

Each step is `POST {MERCHANT_ONBOARDING_API_URL}/merchants/{merchantId}/onboarding/{stepId}`
with `Authorization: Bearer {MERCHANT_ONBOARDING_API_TOKEN}` and
`Idempotency-Key: {merchantId}:{stepId}`. The body is `{ merchant, outputs }`,
where `outputs` holds what the earlier steps returned. A 2xx response's string
fields become the step's output, for example `{ "payoutAccountId": "pa_1" }`.
Never return secrets there: outputs are stored and shown to operators.

## Failure rules

- **Retries.** Network errors, timeouts, 408, 425, 429 and 5xx can be retried. A
  step gets up to 3 attempts in each run. Any other 4xx is a permanent rejection
  and is not retried.
- **Dependencies.** A step whose prerequisite did not succeed is `skipped` and
  shows `blockedBy`. Steps that do not depend on it still run.
- **Saving progress.** Progress is saved after every step. `resume` runs only
  the steps that have not succeeded. A succeeded step is never run again.
- **One run at a time.** Each merchant can have one run in progress per
  instance. A second request gets `409 ONBOARDING_IN_PROGRESS`.

| Outcome | HTTP | Meaning | What to do |
| --- | --- | --- | --- |
| `completed` | 200 | Every step succeeded | Nothing |
| `completed_with_warnings` | 200 | The merchant is live, but an optional step failed | Resume later, or let the merchant configure the step |
| `partial` | 202 | A required step failed but can be retried | Resume once the dependency recovers |
| `action_required` | 422 | A required step was rejected (`needsAction`) | Fix the cause, for example KYB documents, then resume |

Each response lists every step with its `status`, `attempts`, `errorCode`,
`error` and `output`. It also gives `pending` (the steps a resume would run)
and `needsAction`.

Other errors: `400 INVALID_INPUT`, `404 MERCHANT_NOT_FOUND`,
`409 MERCHANT_EXISTS` (use `resume`), `409 ALREADY_COMPLETED`, `413 BODY_TOO_LARGE`,
and `503 MERCHANT_ONBOARDING_UNAVAILABLE` when the API is not configured.

## Configuration

| Variable | Meaning |
| --- | --- |
| `MERCHANT_ONBOARDING_API_URL` | `https` base URL of the onboarding API |
| `MERCHANT_ONBOARDING_API_TOKEN` | Bearer token, at least 16 characters |

If either variable is missing or invalid, the portal logs
`merchant_onboarding.not_configured` and answers every request with 503.
Progress is kept in memory, like the portal's step-up sessions. If an instance
restarts, `start` can be sent again. The idempotency keys let the onboarding API
return the work it already did.

## Observability

Each step outcome and each run writes one JSON line with
`service: "merchant-onboarding"` and updates a counter (`events.snapshot()`):

| Event | Counter key | Meaning |
| --- | --- | --- |
| `merchant_onboarding.step_succeeded` | `.<stepId>`, plus `.duration_ms` | A step finished |
| `merchant_onboarding.step_retried` | `.<stepId>` | An attempt failed and will be retried |
| `merchant_onboarding.step_failed` | `.<stepId>`, plus `.duration_ms` | A step gave up; `reason` is the error code |
| `merchant_onboarding.step_skipped` | `.<stepId>` | A prerequisite did not succeed |
| `merchant_onboarding.run_finished` | `.<outcome>`, plus `.duration_ms` | A run ended with this outcome |
| `merchant_onboarding.rejected` | `.<reason>` | The request was refused before any step ran |

Each line includes the request's `x-trace-id` as `traceId`. Merchant details
such as name, email and webhook URL are not logged.

Alert on a rising rate of `run_finished.action_required`, or on `step_failed`
for one step across many merchants. The second usually means the system behind
that step is down.
