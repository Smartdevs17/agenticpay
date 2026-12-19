# Tax jurisdiction normalization for payment events

`backend/src/events/tax_jurisdiction_mapping` resolves which tax jurisdiction
a payment belongs to from several sources of evidence, using strategy-pattern
dispatch. The ML service has the same resolver in Python at
`ml-service/app/tax_jurisdiction_mapping`.

## Strategies

Default priority order, first usable signal wins:

| Priority | Source | Confidence |
| --- | --- | --- |
| 10 | `tax_id` | documented |
| 20 | `customer_declared` | declared |
| 30 | `billing_address` | documented |
| 40 | `shipping_address` | documented |
| 50 | `ip_geo` | inferred |

Each strategy normalises its own input: country codes are upper-cased and
aliases (`UK`, `USA`, `UAE`, `EL`) are mapped; subdivisions are upper-cased and
`US-CA` style prefixes are stripped. Missing, malformed or unsupported
evidence returns null, so resolution falls through to the next strategy.

The result is `{ country, subdivision, jurisdiction, source, confidence }`
where `jurisdiction` is `US` or `US-CA`.

Custom sources are added without changing existing strategies:

```ts
resolver.register({
  source: 'merchant_of_record',
  priority: 1,
  confidence: 'documented',
  resolve: () => ({ country: 'JP', subdivision: null, jurisdiction: 'JP', source: 'merchant_of_record', confidence: 'documented' }),
});
```

## Event hook and observability

`normalizeTaxJurisdictionForEvent({ eventId, paymentId, signals })` returns
`{ resolved, jurisdiction, tried }` and emits structured JSON lines:

- `tax_jurisdiction.normalized` with source and jurisdiction
- `tax_jurisdiction.unresolved` with reason `no_signal`
- `tax_jurisdiction.strategy_rejected` with reason `invalid_signals`

`createTaxJurisdictionEvents` also keeps counters per event and reason for
metrics export. The ML service resolver returns the same normalized shape and
shares the same priority order and normalization rules.

## Tests

- `backend/src/events/tax_jurisdiction_mapping/index.test.ts`
- `ml-service/tests/test_tax_jurisdiction_mapping.py` (`python3 -m unittest`)

## Mapping plans

How a resolved jurisdiction is taxed (tax type, rate, reverse charge) is set
per tenant with a mapping plan, published through the developer portal and
delivered idempotently to downstream targets. See
[`packages/plan-dsl/tax_jurisdiction_mapping`](../packages/plan-dsl/tax_jurisdiction_mapping/README.md).
