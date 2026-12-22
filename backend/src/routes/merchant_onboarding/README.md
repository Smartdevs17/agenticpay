# Merchant Onboarding for High-Volume Tenants

Idempotent single and batch merchant onboarding routes and developer-portal workflow controller for high-volume payment tenants (Issue #1725).

## Scope

- `backend/src/routes/merchant_onboarding/index.ts` — Core route controller (`MerchantOnboardingRouter`), tier classification (`standard`, `growth`, `enterprise`), throughput/settlement quota provisioning, fail-closed KYB/sanctions gates, batch isolation (`200` / `207` / `422`), and observability hooks.
- `developer-portal/components/merchant_onboarding.ts` — Developer portal workflow controller for tier previews, pre-submission KYB checklist validation, single/batch submission, and live status tracking.

## Tier & Quota Provisioning

| Tier | Trigger | Max TPS | Dedicated Shard | Required KYB Docs |
| --- | --- | --- | --- | --- |
| `standard` | `< $100k/mo` and `< 100 TPS` | `50–249` | No | `business_registration`, `beneficial_ownership` |
| `growth` | `>= $100k/mo` or `>= 100 TPS` | `250–999` | No | `business_registration`, `beneficial_ownership` |
| `enterprise` | `>= $1M/mo` or `>= 500 TPS` | `1,000–10,000` | Yes | `business_registration`, `beneficial_ownership`, `pci_attestation` |

## Safety & Observability

- **Idempotency:** Scoped per `(tenantId, idempotencyKey)`. Identical retries return `replayed: true`; conflicting payloads return `409 IDEMPOTENCY_CONFLICT`.
- **Fail-closed compliance:** Sanctions hits, blocked jurisdictions, or missing tier-specific KYB documents immediately return `422 COMPLIANCE_REJECTED` and cannot be approved.
- **Tenant isolation in batches:** Any sub-merchant whose `tenantId` differs from the batch envelope is rejected with `403 TENANT_MISMATCH` without failing valid sub-merchants.
- **Telemetry events:** Emits `merchant_onboarding.{submitted,replayed,conflict,compliance_rejected,approved,batch_processed}` plus aggregate counters via `getMetrics()`.
