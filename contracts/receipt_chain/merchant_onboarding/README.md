# Signed merchant onboarding jurisdictional routing (issue #1743)

Launching a merchant decides, per jurisdiction, which KYB provider vets the
file, which reviewer queue approves it, which rail settles payouts and which
documents are mandatory. That decision is only safe to act on when it comes
from a routing table nobody can edit silently, so the table is published as a
versioned document signed with HMAC-SHA256 (`signMerchantOnboardingRoutingTable`)
and verified against a rotating key ring (`verifyMerchantOnboardingRoutingTable`).
See `RUNBOOK.md` for the signing secrets and rotation.

- Domain, signing, verification and the receipt chain:
  `contracts/receipt_chain/merchant_onboarding/index.ts`
- Backend service (env loading, launch routing, replay, persistence boundary,
  events and metrics): `backend/src/lib/merchant_onboarding.ts`
- Tests: `contracts/receipt_chain/merchant_onboarding/index.test.ts` and
  `backend/src/lib/merchant_onboarding.test.ts`

## Routing table

```json
{
  "format": "agenticpay.merchant-onboarding-routing.v1",
  "version": 4,
  "effectiveFrom": 1799999940,
  "rules": [
    {
      "jurisdiction": "US",
      "kybProvider": "kyb-global",
      "reviewerQueue": "queue-us",
      "payoutRail": "stellar-usdc",
      "requiredDocuments": ["business_registration", "beneficial_ownership"],
      "settlementCurrencies": ["USD"],
      "manualReview": false,
      "slaHours": 48
    },
    { "jurisdiction": "US-CA", "...": "overrides US for California merchants" },
    { "jurisdiction": "*", "...": "catch-all for every mapped-but-unlisted country" }
  ]
}
```

- A table has 1 to 256 rules with unique jurisdictions. A jurisdiction is an
  ISO 3166-1 country (`US`), an ISO 3166-2 subdivision (`US-CA`) or the
  catch-all `*`. Unknown fields are refused, so nothing unsigned rides along.
- `kybProvider`, `reviewerQueue` and `payoutRail` are route ids
  (`[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`); `requiredDocuments` are
  `[a-z][a-z0-9_]{0,63}` document ids, 1 to 8, no duplicates;
  `settlementCurrencies` are `[A-Z]{3}` codes, 1 to 16, no duplicates;
  `slaHours` is 1 to 2160; `manualReview` is a boolean.
- `canonicalMerchantOnboardingRoutingTable` sorts rules by jurisdiction, so two
  tables with the same rules in different orders produce the same signature
  input. `version` is monotonic and `effectiveFrom` is unix seconds.

## Signing and verification

- `signature` is HMAC-SHA256 over `canonicalMerchantOnboardingRoutingTable(table)`
  with the active key, lowercase hex. The key ring holds one active key (signs)
  plus any keys still being retired (verify only).
- Verification fails closed with a typed code: `MALFORMED`,
  `DUPLICATE_JURISDICTION`, `KEYRING_INVALID`, `UNKNOWN_KID`, `RETIRED_KID`,
  `BAD_SIGNATURE`, `VERSION_ROLLBACK` or `NOT_YET_EFFECTIVE`. A table older
  than one already applied is refused, and a table signed but not effective yet
  never routes.

## Routing an application

`resolveMerchantOnboardingRoute` resolves one application:

1. A subdivision rule (`US-CA`) wins over its country rule (`US`), which wins
   over the catch-all (`*`).
2. A jurisdiction with no matching rule fails with
   `UNMAPPED_JURISDICTION`; there is never a silent default route.
3. The settlement currency must be listed by the matched rule, otherwise the
   application fails with `UNSUPPORTED_SETTLEMENT_CURRENCY`.
4. A malformed application (ids, lowercase country, lowercase currency, negative
   volume, missing timestamp) fails with `INVALID_ROUTE_REQUEST`.

The returned decision carries the matched rule plus the table version and kid
it was taken from, and hands out copies of the document and currency lists, so
editing a decision cannot rewrite the published table.

## Routing receipt chain

Every accepted routing decision is appended as one receipt that commits to the
previous receipt's digest:

```json
{
  "version": 1,
  "sequence": 0,
  "previousDigest": "0000...0000",
  "receiptId": "app-1001",
  "tenantId": "tenant-1",
  "merchantId": "merchant-1",
  "jurisdiction": "US-CA",
  "settlementCurrency": "USD",
  "tableVersion": 4,
  "kid": "2026-q4",
  "kybProvider": "kyb-global",
  "payoutRail": "stellar-usdc",
  "manualReview": true,
  "issuedAt": 1800000000,
  "digest": "<sha256 hex>"
}
```

`verifyMerchantOnboardingRouteReceiptChain` replays the chain from the genesis
digest (or from a stored anchor) and reports the first broken position, so an
edited, removed or forged receipt is detected. The backend service retries one
application idempotently: the same `applicationId` replays the stored receipt
instead of appending a second launch to the chain.

## Running the tests

```sh
npx vitest run contracts/receipt_chain/merchant_onboarding/index.test.ts \
  backend/src/lib/merchant_onboarding.test.ts
```

`make test-merchant-onboarding-routing` runs the same two suites through the
workspace runners used in CI.
