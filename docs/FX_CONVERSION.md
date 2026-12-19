# FX conversion with idempotent delivery

Two modules implement FX conversion:

- `packages/agent-sdk/FX_conversion.ts`: quote validation, exact amount
  conversion and idempotency key derivation.
- `workers/src/jobs/FX_conversion.ts`: scheduled edge job that delivers pending
  conversions to the backend exactly once.

## SDK

```ts
const request = await createFxConversionRequest({
  conversionId: 'conv_1',
  tenantId: 'tenant-1',
  agentId: 'agent-7',
  quote: { quoteId: 'q_1', baseCurrency: 'USD', quoteCurrency: 'EUR', rate: '0.9215', expiresAt: now + 60 },
  sourceAmountMinor: '10000',
  destinationAccountId: 'acct_1',
  nowSeconds: now,
});
// request.destinationAmountMinor === '9215'
// request.idempotencyKey === 'fx_<sha256 of canonical request parts>'
```

- Amounts are integer minor units (bigint or decimal string). Rates are
  decimal strings and are converted with exact fraction arithmetic and
  round-half-up. No float is used.
- The idempotency key is derived from tenant, agent, quote, source amount and
  destination account. A retry with the same inputs reuses the key; changing
  any input yields a new key.
- Quotes past `expiresAt` are refused with `QUOTE_EXPIRED`.

## Edge job

`runFxConversionBatch` pulls pending conversions from
`GET /api/v1/fx/conversions/pending` (service scope `edge:fx-conversion`) and
posts each one to `POST /api/v1/fx/conversions` with an `Idempotency-Key`
header. The job is registered in the worker job manifest every 5 minutes.

- KV marks delivered keys for 7 days, so a page replay skips them without a
  request. The backend deduplicates by the same key, covering a lost KV write
  or two workers racing.
- Network errors, 408, 425, 429 and 5xx are retried with backoff. If an item
  still fails, the cursor does not advance and the next run replays the page.
- Permanent 4xx failures are recorded and skipped for 24 hours.
- Each run logs one JSON line: `{ "event": "fx_conversion.delivery", ... }`
  with `fetched`, `delivered`, `duplicates`, `failed`, `retryable` counters.

## Tests

- `packages/agent-sdk/FX_conversion.test.ts`
- `workers/src/jobs/FX_conversion.test.ts`
