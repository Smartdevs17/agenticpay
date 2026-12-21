# Chargeback Record with Resumable Progress (#1735)

Exposes chargeback evidence collection checkpoints and resumable webhook
ingestion across:

- `backend/src/webhooks/chargeback_record.ts`: Signed webhook handler
  (`x-chargeback-record-signature`) and `ChargebackProgressTracker` with
  optimistic versioning, idempotent step replays, out-of-order resume guidance,
  and integration with `backend/src/services/chargebacks.ts`.
- `developer-portal/app/chargeback_record/`: Portal page and checkpoint resume
  plan helpers (`computeChargebackResumePlan`,
  `formatChargebackCheckpointSummary`).
