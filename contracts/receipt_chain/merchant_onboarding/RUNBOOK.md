# Merchant onboarding routing: signing secrets and rotation runbook

The jurisdictional routing table decides how every merchant launch is handled:
which KYB provider vets it, which reviewer queue approves it, which rail
settles payouts and which documents are mandatory. Onboarding refuses to route
an application unless the table's HMAC-SHA256 signature verifies with a key in
the current key ring
(`contracts/receipt_chain/merchant_onboarding/index.ts`). This runbook covers
the signing secrets: how they are configured, how they are rotated without
stopping launches, and what to do when one leaks.

## Configuration

| Variable | Example | Meaning |
| --- | --- | --- |
| `MERCHANT_ONBOARDING_ROUTING_KEYS` | `2026-q4:<base64>,2027-q1:<base64>` | Every key still trusted to **verify** a routing table. Each secret is at least 32 random bytes, base64 encoded. |
| `MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID` | `2027-q1` | The key new routing tables are **signed** with. Must appear in `MERCHANT_ONBOARDING_ROUTING_KEYS`. |
| `MERCHANT_ONBOARDING_ROUTING_TABLE` | `{"table":{...},"kid":"2027-q1","signature":"<hex>"}` | The published, signed routing table `MerchantOnboardingJurisdictionRouter` launches merchants against. |

`parseMerchantOnboardingRoutingKeyRing` fails closed: if either key variable is
missing, a kid is listed twice, a secret is shorter than 32 bytes or the active
kid is not listed, it throws `KEYRING_INVALID` and no application is routed.
Error messages name the kid, never the secret. A missing, malformed or
unverifiable `MERCHANT_ONBOARDING_ROUTING_TABLE` makes every launch answer
`503 ROUTING_TABLE_REJECTED` instead of routing against a table that cannot be
trusted.

Name kids after the period they were created in (`2027-q1`), so it is obvious
which one is older. Store secrets in the secret manager, never in the repo or
in a ticket.

Generate a secret with:

```sh
openssl rand -base64 32
```

Publishing a new table:

1. Edit the rules (jurisdiction, KYB provider, reviewer queue, payout rail,
   documents, currencies, SLA) and bump `version` monotonically.
2. Sign the table with the active kid and publish the JSON document as
   `MERCHANT_ONBOARDING_ROUTING_TABLE`.
3. Roll out the new value to every service that routes launches. A table with a
   lower `version` than one already applied is refused (`VERSION_ROLLBACK`),
   and a table whose `effectiveFrom` is in the future never routes
   (`NOT_YET_EFFECTIVE`), so a partial rollout cannot downgrade routing.

## Signals to watch

`MerchantOnboardingJurisdictionRouter` emits one
`merchant_onboarding_routing.*` event per outcome and keeps
`MerchantOnboardingRoutingMetrics` counters. Forward both to your logs and
metrics backend.

| Event / counter | Meaning | Action |
| --- | --- | --- |
| `merchant_onboarding_routing.table_verified` | A launch was routed under `version`, signed by `kid` | None |
| `retiringKeyUses` | The table verifies, but with a key that is no longer active | Finish step 3 of the rotation below |
| `merchant_onboarding_routing.table_rejected` / `tablesRejected` | The table did not verify (`MALFORMED`, `BAD_SIGNATURE`, `UNKNOWN_KID`, `RETIRED_KID`, `VERSION_ROLLBACK`, `NOT_YET_EFFECTIVE`) | Launches fail closed with 503. Page the onboarding on-call |
| `merchant_onboarding_routing.routed` / `applicationsRouted` | An application resolved to its jurisdictional route; `receiptHead` extends the receipt chain | None |
| `manualReviewsQueued` | Routed applications whose jurisdiction requires manual review | Staff the reviewer queues to their SLA |
| `merchant_onboarding_routing.receipt_replayed` / `receiptsReplayed` | An application was retried and replayed its stored receipt | Expected on client retries; investigate bursts |
| `merchant_onboarding_routing.rejected` / `applicationsRejected` | Invalid applications, unmapped jurisdictions or unsupported settlement currencies | Fix the application or add the jurisdiction rule |

Alert on any `merchant_onboarding_routing.table_rejected`, and on
`retiringKeyUses > 0` for longer than the rotation window you agreed on (we
suggest 7 days).

## Planned rotation (no downtime)

Do this every quarter, and whenever someone with access to the secret leaves.

1. **Add the new key as verify-only.** Generate a secret and append it to
   `MERCHANT_ONBOARDING_ROUTING_KEYS`. Leave
   `MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID` on the old key. Deploy every
   service that verifies routing tables. Nothing changes yet: the published
   table still verifies with the old key.
2. **Switch signing.** Set `MERCHANT_ONBOARDING_ROUTING_ACTIVE_KID` to the new
   kid and deploy the service that signs tables. `retiringKeyUses` starts
   counting, because the published table is still signed with the old key.
3. **Re-sign the published table.** Sign the current rules with the new active
   kid and publish the new `MERCHANT_ONBOARDING_ROUTING_TABLE`. Keep the old kid
   listed for one more deploy window so in-flight launches verify.
4. **Retire the old key.** Remove the old `kid:secret` entry from
   `MERCHANT_ONBOARDING_ROUTING_KEYS` and deploy once `retiringKeyUses` has
   stayed at 0 for a full day.

## If a secret leaks

1. Revoke the leaked kid by listing it in `revokedKids` where the routing table
   is verified, so every table signed with it stops verifying immediately
   (`RETIRED_KID`).
2. Rotate to a fresh kid with the steps above, skipping the overlap window.
3. Re-publish and re-sign the current table with the new kid. Applications that
   were already routed keep their hash-chained receipts, so the audit trail
   still verifies; only new launches wait for the fresh table.
