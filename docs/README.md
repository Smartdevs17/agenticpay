# AgenticPay Documentation

Use this page as the entry point for the repository's maintained guides. API-specific implementation notes live in [`backend/docs`](../backend/docs/).

## Start here

- [Local development with the dev container](DEVCONTAINER.md)
- [Architecture overview](architecture.md)
- [API overview](api.md)
- [Deployment guide](deployment.md)
- [Troubleshooting](troubleshooting.md)
- [Contributing](../CONTRIBUTING.md)
- [Code owners and review rules](CODEOWNERS.md)

## Architecture decisions

- [Architecture decision records (ADRs)](adr/README.md) — how decisions are proposed, recorded and superseded, and the rules `make adr-validate` enforces in CI

## Payments and billing

- [Chargeback management](CHARGEBACK_MANAGEMENT.md)
- [Instant transfers](INSTANT_TRANSFERS.md)
- [Marketplace escrow](MARKETPLACE_ESCROW.md)
- [Escrow state machine with explicit transition guards](../contracts/escrow/README.md)
- [Merchant dashboard metrics: typed actions and runbook](../backend/src/merchant_dashboard_metric/README.md)
- [Merchant dashboard metrics: public API service](../backend/src/services/merchant_dashboard_metric/README.md)
- [Merchant risk tiering](MERCHANT_RISK_TIERING.md)
- [Nano (XNO) settle rail](NANO_SETTLE_RAIL.md)
- [Payment links](PAYMENT_LINKS.md)
- [Payment correctness](PAYMENT_CORRECTNESS.md)
- [Payment provider routing](PAYMENT_ROUTING.md)
- [Provider routing plans and abuse-report quarantine](../packages/plan-dsl/README.md)
- [Shared payment policy evaluation](../packages/agent-sdk/policy_evaluation/README.md)
- [Policy-evaluation layer and enforcement boundary](../backend/docs/POLICY_EVALUATION.md)
- [Analyst decision manifest](../contracts/batch_payout/analyst_decision_log/README.md)
- [Ledger write replay guard](../backend/docs/LEDGER_WRITE.md)
- [Signed escrow capability negotiation](../contracts/escrow/capability_negotiation/README.md)
- [Provider failover with short-lived scoped tokens](../contracts/escrow/provider_failover/README.md)
- [Signed provider routing intents](../packages/payment-types/provider_routing/README.md)
- [Credential vault entry behind a feature flag](../packages/payment-types/credential_vault_entry/README.md)
- [Direct debit mandates: audit trail and abuse-report intake](../backend/src/webhooks/direct_debit_mandate/README.md)
- [Shared backoff policy and event retry manifest](../packages/agent-sdk/backoff_policy/README.md)
- [Shared discount coupon core and webhook receiver](../backend/src/lib/discount_coupon/README.md)
- [Memo attachment normalisation and review queue](../workers/src/handlers/memo_attachment/README.md)
- [Tax jurisdiction mapping: secret rotation runbook](../contracts/receipt_chain/tax_jurisdiction_mapping/RUNBOOK.md)
- [Merchant onboarding jurisdictional routing: signed tables and rotation runbook](../contracts/receipt_chain/merchant_onboarding/RUNBOOK.md)
- [Tax jurisdiction normalization for payment events](TAX_JURISDICTION_MAPPING.md)
- [Tax jurisdiction mapping plans with idempotent delivery](../packages/plan-dsl/tax_jurisdiction_mapping/README.md)
- [FX conversion with idempotent delivery](FX_CONVERSION.md)
- [Discount coupons and webhook fan-out](DISCOUNT_COUPON.md)
- [PCI vault entry](PCI_VAULT_ENTRY.md)
- [Payout destination with per-region routing](../packages/payment-types/payout_destination/README.md)
- [Fiat on-ramp with per-tenant policy](../developer-portal/app/fiat_on_ramp/README.md)
- [Agent invocation with operator override](../packages/agent-sdk/agent_invocation/README.md)
- [Rate-limit window with partial-failure semantics](../packages/agent-sdk/rate_limit_window/README.md)
- [Mobile transaction search index with signed audit trail](../mobile/src/features/transaction_search_index/README.md)
- [Payout approvals](PAYOUT_APPROVALS.md)
- [Payout idempotency](PAYOUT_IDEMPOTENCY.md)
- [Payout reliability](PAYOUT_RELIABILITY.md)
- [Subscription usage billing](SUBSCRIPTION_USAGE_BILLING.md)
- [Multi-currency balances](MULTI_CURRENCY_BALANCES.md)
- [Cross-chain settlement proof relayer (Stellar ⇄ EVM)](../contracts/bridges/relayer/README.md)
- [Wallet payments](WALLET_PAYMENTS.md)
- [Withdrawal approval security](WITHDRAWAL_SECURITY.md)

## Integrations and SDKs

- [API documentation](API-DOCS.md)
- [SDK overview](sdk/README.md)
- [SDK error handling](sdk/ERROR-HANDLING.md)
- [Payment and payout security](security/payment-security.md)
- [Webhook signature verification](security/webhook-signatures.md)

## Operations and security

- [Disaster recovery](DISASTER_RECOVERY.md)
- [Logging](logging.md)
- [Security policy](security-policy.md)
- [Audit logging](security/audit-logging.md)
- [Provider credentials encryption](security/provider-credentials-encryption.md)
- [KYC document encryption at rest](security/kyc-document-encryption.md)
- [KYC packet webhook, persistence boundary and resumable progress](../backend/src/webhooks/KYC_packet/README.md)
- [Resumable org policy snapshots across backend and ML service](../ml-service/app/org_policy_snapshot/README.md)
- [API key rotation server actions](../backend/src/events/API_key_rotation/README.md)
- [Webhook replay receipts](security/webhook-replay-receipts.md)
- [Session refresh with webhook fan-out](../workers/src/jobs/session_refresh/README.md)
- [Deterministic backoff policy and replay](../packages/payment-types/backoff_policy/README.md)
- [In-app alerts with graceful degradation](../packages/payment-types/in_app_alert/README.md)
- [Session refresh with idempotent delivery](../contracts/receipt_chain/session_refresh/README.md)
- [Webhook delivery step-up](../developer-portal/README.md#webhook-delivery-behind-step-up-webauthn)
- [Worker service tokens and mutual TLS](security/service-tokens.md)
- [Verification quotas](security/verification-quotas.md)
- [SMS fallback with a single clock abstraction](../ml-service/app/SMS_fallback/README.md)
- [Merchant onboarding for high-volume tenants](../backend/src/routes/merchant_onboarding/README.md)
- [Chargeback record with staged rollout](../ml-service/app/chargeback_record/README.md)
- [Fraud signal with graceful degradation](../ml-service/app/fraud_signal/README.md)
- [Request and data hardening](security/request-hardening.md)
- [AML transaction monitoring](AML_TRANSACTION_MONITORING.md)
- [Sanctions screening](SANCTIONS_SCREENING.md)
- [PCI DSS compliance dashboard](PCI_DSS_DASHBOARD.md)
- [Configuration reference](config/CONFIGURATION.md)

## Keeping this index healthy

Run `npm run test:docs` from the repository root after moving or renaming a linked guide. The test checks every local Markdown link on this page and fails when its target does not exist.
