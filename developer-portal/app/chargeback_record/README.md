# Chargeback record with resumable progress

Chargeback record ingestion and developer-portal resumable progress endpoints live under:

- `backend/src/webhooks/chargeback_record.ts` — `ChargebackProgressTracker`, `InMemoryChargebackProgressStore`, and `ChargebackWebhookReceiver`
- `developer-portal/app/chargeback_record/index.ts` — `listChargebackRecords`, `getChargebackCheckpoint`, `resumeChargebackEvidence`, `submitChargebackRecord`

## Resumable checkpoint model

Every webhook response and developer-portal checkpoint query returns:

```json
{
  "chargebackId": "cb_100",
  "status": "collecting",
  "nextSequence": 2,
  "collected": ["receipt"],
  "missing": ["delivery_proof"],
  "ready": false,
  "resumableUntil": 1700604800,
  "version": 2
}
```

- Opening an existing chargeback with the same `(paymentId, merchantId)` resumes cleanly (`resumed: true`).
- Evidence steps are numbered sequentially (`sequence === nextSequence`). Replaying an identical step is idempotent (`duplicate: true`); skipping ahead returns `409 OUT_OF_ORDER` with `expectedSequence` without poisoning the webhook idempotency cache; conflicting evidence at an existing sequence returns `409 STEP_CONFLICT`.
- Submission requires `ready === true` (otherwise `422 INCOMPLETE` with the `missing` list). Expired windows return `410 PROGRESS_EXPIRED`.

## Security and observability

- Webhooks require HMAC-SHA256 `x-chargeback-signature: t=<unix>,v1=<hex>` within a 300s replay window and refuse raw cardholder/document fields (`422 SENSITIVE_FIELD_REJECTED`).
- Portal mutations require an authenticated `admin` actor with step-up verification and a valid `Idempotency-Key`.
- Structured JSON events are emitted under `chargeback_record.*` (webhook) and `chargeback_portal.*` (portal) with counter snapshots.

## Tests

- `backend/src/webhooks/__tests__/chargeback_record.test.ts`
- `developer-portal/app/chargeback_record/index.test.ts`
