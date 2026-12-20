# Tax Jurisdiction Mapping Types (`packages/payment-types/tax_jurisdiction_mapping`)

Shared wire contract and feature-flag policy validators for exposing tax jurisdiction mapping behind a feature flag (#1753).

- `validateTaxMappingFlagPolicy` / `isTaxMappingEnabledForTenant`: deterministic kill-switch, deny/allow list, and percentage rollout checks.
- `validateTaxJurisdictionJobItem`: strict runtime validation for worker job payloads.
- Consumed by `workers/src/jobs/tax_jurisdiction_mapping.ts`.
