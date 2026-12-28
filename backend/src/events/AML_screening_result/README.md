# AML Screening Result with Per-Region Routing (`#1723`)

Production event engine and developer-portal HTTP surface for routing AML screening requests by regulatory region while enforcing data residency, regional risk thresholds, idempotency, and observability.

## Scope

- `backend/src/events/AML_screening_result/index.ts` — Core per-region router, regional threshold evaluator, idempotent store, and observability hooks.
- `backend/src/events/AML_screening_result/index.test.ts` — Unit & integration tests for routing, residency enforcement, failover, idempotency, and metrics.
- `developer-portal/app/AML_screening_result.ts` — Admin/operator portal HTTP handlers (`handleSubmitAmlScreening`, `handleGetAmlScreeningResult`, `handleUpdateAmlRegionRoute`).
- `developer-portal/app/AML_screening_result.test.ts` — Portal handler tests covering WebAuthn step-up, operator auth, idempotency headers, and tenant isolation.

## Default Per-Region Routing Matrix

| Region | Regime | Cross-Region Fallback | Review Threshold | Block Threshold |
| --- | --- | --- | ---: | ---: |
| `US` | `FINCEN` | Disallowed (in-region DR only) | 55 | 85 |
| `EU` | `AMLD6` | Disallowed (in-region DR only) | 45 | 75 |
| `UK` | `FCA` | Disallowed (in-region DR only) | 45 | 75 |
| `APAC` | `MAS` | Allowed (`GLOBAL` fallback) | 50 | 80 |
| `LATAM` | `FATF` | Allowed (`GLOBAL` fallback) | 50 | 80 |
| `GLOBAL` | `FATF` | Allowed | 50 | 80 |

Any match on strict sanctions lists (`OFAC`, `EU_SANCTIONS`, `UK_HMT`, `UN_CONSOLIDATED`) forces `decision = "blocked"` regardless of numeric risk score.

## Observability

- **Structured Events:** `aml_screening.routed`, `aml_screening.completed`, `aml_screening.replayed`, `aml_screening.fallback`, `aml_screening.rejected`, `aml_screening.route_updated`.
- **Metrics (`getMetrics()`):** `screenedTotal`, `replayedTotal`, `fallbackTotal`, `rejectedTotal`, `providerFailureTotal`, `decisions`, and `routedByRegion`.
- **PII Hygiene:** `subjectId` is stored and emitted only as a tenant-salted SHA-256 `subjectHash`.

## Running Tests

```bash
npm --workspace backend run test -- src/events/AML_screening_result/index.test.ts
npm --prefix developer-portal run test -- app/AML_screening_result.test.ts
```
