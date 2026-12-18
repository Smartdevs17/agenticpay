# plan-dsl: provider routing

`provider_routing.ts` parses tenant routing plans, resolves the payment
provider for a payment, and takes in abuse reports that can quarantine a
provider for one tenant. It has no dependencies. The portal endpoints live in
`developer-portal/app/provider_routing`.

## Grammar

```
# comments start with '#'
route network=stellar currency=USDC|EURC min_amount=100 -> soroban, credit
route region=eu merchant_tier=gold -> evm
default -> credit
```

- One rule per line: `route <key=value[|value]>... -> provider[, provider]`.
- Keys: `network`, `currency`, `token`, `merchant_tier`, `region`, and
  `min_amount` / `max_amount` (integer minor units, one value only).
- Exactly one `default -> ...` rule, and it must be last.
- Limits: 8 KB per plan, 64 rules, 8 conditions per rule, 8 alternatives per
  condition, and 4 providers per rule. A duplicate key in a rule is a syntax
  error.

## Scope

`createRoutingScope(tenantId, providers)` names the providers a tenant may
route to. A plan that names any other provider is rejected with
`PROVIDER_OUT_OF_SCOPE`, with the line number. The portal reads scopes from
`PROVIDER_ROUTING_SCOPES` (`tenant-a:soroban,evm;tenant-b:credit`) and
refuses all routing when the variable is empty.

## Abuse-report intake and quarantine

`AbuseReportIntake.submit(body, { reporterId, tenantId })` accepts
`{ providerId, category, description, evidenceUrls? }`:

- Unknown keys are rejected, and evidence URLs must be `https`.
- The reporter and tenant come from the session, never from the body.
- Each reporter can file 10 reports per hour (`RATE_LIMITED`). A repeat report
  on the same provider is acknowledged as a duplicate and does not count.
- A tenant keeps at most 1000 open reports.
- When 3 distinct reporters (configurable, minimum 2) report one provider
  within 24 hours, that provider is quarantined for 72 hours for that tenant
  only. `resolveProviders` then skips it and falls through to the next
  provider or rule. If nothing is left, it returns `ROUTE_UNAVAILABLE`.
  `release()` lifts a quarantine early.

## Error codes

| Code | Status |
| --- | --- |
| `PLAN_TOO_LARGE` | 413 |
| `PLAN_SYNTAX`, `INVALID_PAYMENT`, `INVALID_REPORT` | 400 |
| `PROVIDER_OUT_OF_SCOPE` | 403 |
| `INVALID_SCOPE` | 404 |
| `RATE_LIMITED` | 429 |
| `ROUTE_UNAVAILABLE` | 503 |

## Observability

`createProviderRoutingEvents()` counts each event and writes one JSON line for
it:

- `provider_routing.plan_accepted` and `provider_routing.plan_rejected`
- `provider_routing.route_resolved` and `provider_routing.route_unavailable`
- `provider_routing.report_accepted`, `provider_routing.report_duplicate` and `provider_routing.report_rejected`
- `provider_routing.provider_quarantined`

Page on `provider_quarantined`: one tenant has lost a provider.

## Tests

`make test-hardening` runs `provider_routing.test.ts` (51 tests) and the
portal handler tests.
