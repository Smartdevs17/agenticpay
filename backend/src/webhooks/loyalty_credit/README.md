# Loyalty credit with operator override

Loyalty credit webhooks, ledger accounting, and audited operator-override middleware live under:

- `backend/src/webhooks/loyalty_credit/index.ts` — `LoyaltyCreditLedger`, `LoyaltyCreditWebhookReceiver`, and `verifyOverrideAuditChain`
- `backend/src/middleware/loyalty_credit.ts` — `requireLoyaltyOperatorOverride` and `createLoyaltyOverrideExecutor`

## Capabilities

- **Signed webhook ingestion:** Verifies `x-loyalty-credit-signature: t=<unix>,v1=<hex>` with constant-time HMAC-SHA256, 300s replay tolerance, multi-secret rotation, and per-event idempotency for `loyalty.credit.issued`, `loyalty.credit.redeemed`, and `loyalty.credit.voided`.
- **Automated caps & FIFO redemption:** Standard automated issuances enforce `maxSingleCreditMinor` and `maxCustomerBalanceMinor` caps; redemptions consume soonest-expiring credits first.
- **Audited operator overrides:** Authenticated `admin`, `owner`, or `ops_override` callers providing `x-override-reason` (8–240 chars), `x-override-ticket`, and `Idempotency-Key` can execute `grant` (up to `maxOperatorOverrideMinor`), `clawback`, or `extend_expiry` overrides recorded in a SHA-256 hash-chained audit trail (`verifyOverrideAuditChain`).
- **Observability:** Structured JSON `loyalty_credit.*` events (`issued`, `redeemed`, `voided`, `override_authorized`, `override_applied`, `override_denied`, `duplicate`, `signature_rejected`, `refused`) and counter snapshots.

## Tests

- `backend/src/webhooks/loyalty_credit/index.test.ts`
- `backend/src/middleware/__tests__/loyalty_credit.test.ts`
