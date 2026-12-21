# Fiat on-ramp with per-tenant policy

Per-tenant fiat on-ramp policy enforcement and developer-portal endpoints live under:

- `packages/agent-sdk/fiat_on_ramp.ts` — `FiatOnRampPolicyEngine`, fail-closed tenant policy validation, rolling 24h daily volume quotas, fee quoting, idempotent order commit, and `fiat_on_ramp.*` telemetry
- `developer-portal/app/fiat_on_ramp/index.ts` — `upsertTenantOnRampPolicy`, `getTenantOnRampPolicy`, `createOnRampQuote`, and `executeOnRampOrder` Web API handlers

## Policy controls

- Unconfigured or disabled tenants fail closed (`403`).
- Enforces per-tenant allowed fiat currencies, crypto assets, payment methods, country allow/deny lists (plus global sanctioned blocklist), minimum KYC tier, single-order bounds, and 24-hour rolling volume caps.

## Tests

- `packages/agent-sdk/fiat_on_ramp.test.ts`
- `developer-portal/app/fiat_on_ramp/index.test.ts`
