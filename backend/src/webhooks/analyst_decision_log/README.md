# Analyst Decision Log with Jurisdictional Routing

Implements an HMAC-signed, append-only hash-chained compliance analyst decision log with regional data residency partitioning and a residency-scoped developer portal presenter (#1755).

## Components

- **Backend webhook receiver & hash chain (`backend/src/webhooks/analyst_decision_log/index.ts`)**:
  - Verifies `x-agenticpay-decision-signature` (`t=<unix>,v1=<hex>`) with constant-time comparison, timestamp replay window, and secret rotation support.
  - Routes decisions by ISO-3166 country into residency partitions (`EU`, `UK`, `US`, `APAC`, `AF`, `GLOBAL`) with regional compliance desks and retention windows (`eu-aml-desk`, `uk-fca-desk`, `us-fincen-desk`, `apac-mas-desk`, `af-compliance-desk`, `global-risk-desk`).
  - Enforces dual sign-off (`pending_second_signoff → finalized`, forbidding self-countersign) and verifies append-only SHA-256 partition chains (`verifyPartitionChain`).
- **Developer portal query & view model (`developer-portal/app/analyst_decision_log.ts`)**:
  - Enforces tenant residency boundaries (`CROSS_RESIDENCY_FORBIDDEN`) so regional desks only read authorized partitions.
  - Masks analyst email addresses, HTML-escapes rationale text for safe rendering, builds query parameters, and summarizes jurisdictional queue KPIs.

## Running Tests

```bash
npx vitest run backend/src/webhooks/analyst_decision_log/index.test.ts \
  developer-portal/app/analyst_decision_log.test.ts
```
