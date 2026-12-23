# Payment Preview with Human-in-the-Loop (HITL) Review (`#1722`)

Provides deterministic payment preview quoting and policy-gated HITL approval workflows under `packages/plan-dsl/payment_preview` plus the background review sweep / execution worker in `workers/src/jobs/payment_preview.ts`.

## Key Features
- Exact integer minor-unit fee and FX target estimation (`computePaymentQuote`).
- Configurable HITL triggers (amount thresholds, dual-control threshold, new beneficiary, cross-currency, risk score).
- Enforced reviewer separation (no self-approval, no duplicate reviewer votes) and deterministic review TTL expiration.
