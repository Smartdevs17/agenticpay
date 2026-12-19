# plan-dsl: tax jurisdiction mapping with idempotent delivery

Issue #1752. A tenant publishes a plan that maps tax jurisdictions to a tax
treatment. The developer portal delivers each published plan to the
configured targets exactly once. The backend resolver in
`backend/src/events/tax_jurisdiction_mapping` decides *which* jurisdiction a
payment belongs to (`US`, `US-CA`); this plan decides *how* that jurisdiction
is taxed.

- `index.ts`: parser, resolver and plan digest. No dependencies.
- `delivery.ts`: idempotent delivery to targets.
- Portal endpoints: `developer-portal/app/tax_jurisdiction_mapping.ts`.

## Grammar

```
# comments start with '#'
map DE    -> vat rate=19 reverse_charge=b2b code=DE-STD
map US-CA -> sales_tax rate=7.25
map US    -> sales_tax rate=0
default   -> none
```

- `map <jurisdiction> -> <tax type> [rate=] [reverse_charge=] [code=]`, one
  per line. Jurisdictions are `DE` or `US-CA` (upper case, as the backend
  resolver emits them).
- Tax types: `vat`, `gst`, `sales_tax`, `none`. Every type except `none`
  needs `rate`, a percentage with at most two decimals (stored as basis
  points, so `7.25` is `725`). `none` takes no rate.
- `reverse_charge=b2b|all` is allowed for `vat` and `gst`. `code` is an
  optional tenant tax code (1-32 characters).
- `default -> ...` is optional and may appear once. Without it, an unmapped
  jurisdiction is `UNMAPPED_JURISDICTION`.
- Limits: 16 KB per plan and 500 mappings. Mapping a jurisdiction twice is an
  error. Errors carry the line number.

`resolveTaxMapping(plan, 'US-NY')` checks the subdivision, then the country,
then `default`, and returns the treatment with `matched` (`US-NY`, `US` or
`default`) and `source` (`subdivision`, `country`, `default`).

`taxMappingPlanDigest(plan)` is SHA-256 (Web Crypto) over the canonical
mappings. It ignores order, spacing, comments and line numbers, so the same
rules always give the same digest.

## Idempotent delivery

`TaxMappingDeliverer.deliver(payload, targets)`:

- Each (tenant, plan digest, target) gets a deterministic key
  `txm_<40 hex>`, sent as the `Idempotency-Key` header with a JSON body
  `{ version, tenantId, planDigest, publishedBy, mappings }`.
- Keys that reached their target are kept in a ledger
  (`TaxMappingDeliveryLedger`, in memory by default; use a durable store
  when the portal runs more than one instance). Delivering them again is
  skipped and reported as `duplicate`.
- `2xx` is delivered. `409` means the target already has it and also counts
  as delivered. Network errors, `408`, `429` and `5xx` are retried with
  exponential backoff (3 attempts, 250 ms base). Other `4xx` are permanent
  and not retried.
- Targets are independent; a failing target does not block the others.
  Concurrent deliveries of the same key share one attempt.
- Targets come from `TAX_MAPPING_DELIVERY_TARGETS`
  (`backend=https://api.example.com/v1/tax/mappings,erp=https://erp.example.com/hooks/tax`).
  They must use https, except `localhost` during development.

## Portal endpoints

`handlePublishTaxMapping` (admin session plus WebAuthn step-up):

- Body `{ tenantId, source }`, at most 20 KB, and an `Idempotency-Key`
  header (16-128 characters). Keys are scoped to the operator and kept for
  24 hours.
- The same key and body replay the first response with
  `idempotent-replayed: true`; a concurrent duplicate waits for the first
  call. The same key with a different body is `409 IDEMPOTENCY_KEY_REUSED`.
- Publishing a plan identical to the current one returns `changed: false`
  and does not call targets that already have it.
- If any target did not receive the plan the answer is
  `502 DELIVERY_INCOMPLETE` with per-target outcomes, and the key is not kept,
  so retrying the same request finishes the delivery.

`handleResolveTaxMapping` (operator session): `{ tenantId, jurisdiction }`
returns the resolution and the plan digest, or `404 PLAN_NOT_FOUND`.

Tenants come from `TAX_MAPPING_TENANTS` (`tenant-a,tenant-b`). With nothing
configured every tenant is unknown (`404 INVALID_TENANT`), so the portal fails
closed.

## Observability

`createTaxMappingDeliveryEvents()` writes `tax_mapping.*` JSON lines and keeps
counters per event and reason: `published`, `publish_replayed`,
`publish_rejected` (with the error code), `resolved`, `delivery_succeeded`,
`delivery_skipped`, `delivery_retried` and `delivery_failed` (`permanent` or
`retries_exhausted`).

## Tests

- `packages/plan-dsl/tax_jurisdiction_mapping/index.test.ts`
- `packages/plan-dsl/tax_jurisdiction_mapping/delivery.test.ts`
- `developer-portal/app/tax_jurisdiction_mapping.test.ts`
