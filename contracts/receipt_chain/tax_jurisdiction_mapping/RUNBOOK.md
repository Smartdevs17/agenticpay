# Tax jurisdiction mapping: signing secrets and rotation runbook

The tax jurisdiction mapping decides how much is withheld from every payout
and which report each payout is filed on. Batch payouts refuse to run against a
mapping unless its HMAC-SHA256 signature verifies with a key in the current key
ring (`contracts/batch_payout/tax_jurisdiction_mapping.ts`). This runbook covers
the signing secrets: how they are configured, how to rotate them without
stopping payouts, and what to do when one leaks.

## Configuration

| Variable | Example | Meaning |
| --- | --- | --- |
| `TAX_MAPPING_KEYS` | `2026-q4:<base64>,2027-q1:<base64>` | Every key still trusted to **verify** a mapping. Each secret is at least 32 random bytes, base64 encoded. |
| `TAX_MAPPING_ACTIVE_KID` | `2027-q1` | The key new mappings are **signed** with. Must appear in `TAX_MAPPING_KEYS`. |

`parseTaxMappingKeyRing` fails closed: if either variable is missing, a kid is
listed twice, a secret is shorter than 32 bytes or the active kid is not
listed, it throws `KEYRING_INVALID` and no batch is planned. Error messages
name the kid, never the secret.

Name kids after the period they were created in (`2027-q1`), so it is obvious
which one is older. Store secrets in the secret manager, never in the repo or
in a ticket.

Generate a secret with:

```sh
openssl rand -base64 32
```

## Signals to watch

`enforceTaxJurisdictions` reports through `onEvent` and `TaxEnforcementMetrics`.
Forward both to your logs and metrics backend.

| Event / counter | Meaning | Action |
| --- | --- | --- |
| `tax_mapping.verified` | A batch was planned under mapping `version`, signed by `kid` | None |
| `tax_mapping.retiring_key` / `retiringKeyUses` | The mapping verifies, but with a key that is no longer active | Finish step 3 of the rotation below |
| `tax_mapping.rejected` / `mappingsRejected` | The mapping did not verify (`BAD_SIGNATURE`, `UNKNOWN_KID`, `RETIRED_KID`, `VERSION_ROLLBACK`, `NOT_YET_EFFECTIVE`, `MALFORMED`) | Payouts are blocked. Page the payouts on-call |
| `tax_batch.refused` / `batchesRefused`, `violations` | Items are unmapped or contradict KYC | Fix the mapping or the payee record. The batch did not run |
| `tax_batch.withheld` | Totals and the new receipt-chain head | Store `head` with the batch |

Alert on any `tax_mapping.rejected`, and on `retiringKeyUses > 0` for longer
than the rotation window you agreed on (we suggest 7 days).

## Planned rotation (no downtime)

Do this every quarter, and whenever someone with access to the secret leaves.

1. **Add the new key as verify-only.** Generate a secret and append it to
   `TAX_MAPPING_KEYS`. Leave `TAX_MAPPING_ACTIVE_KID` on the old key. Deploy
   every service that verifies mappings. Nothing changes yet: the old mapping
   still verifies with the old key.
2. **Switch signing.** Set `TAX_MAPPING_ACTIVE_KID` to the new kid and deploy
   the service that signs mappings. From now on `tax_mapping.retiring_key`
   fires for each batch, because the published mapping is still signed with the
   old key.
3. **Re-sign the published mapping.** Run `signTaxMapping(mapping, keyRing)`
   with the new ring and publish the result. Use the same `version` if the
   rules did not change, or the next version if they did. Confirm that
   `tax_mapping.verified` now shows the new kid and that `retiringKeyUses`
   stops growing.
4. **Remove the old key.** Once no mapping signed with the old kid is in use,
   including any held by a delayed batch, remove it from `TAX_MAPPING_KEYS` and
   deploy. A mapping still signed with it now fails with `UNKNOWN_KID`, so make
   sure step 3 finished first.
5. **Destroy the old secret** in the secret manager and record the rotation
   (kids, dates, operator) in the change log.

Receipts already issued keep the kid and mapping version they were made under.
They are hash-chained, not HMAC-signed, so rotating keys never invalidates past
receipts.

## Emergency: a signing secret has leaked

Someone holding the secret can sign a mapping with, for example, 0% withholding.
Act at once:

1. **Revoke the leaked kid.** Pass it in `revokedKids` to
   `enforceTaxJurisdictions` (for example through a `TAX_MAPPING_REVOKED_KIDS`
   setting read by the payout service). It is refused with `RETIRED_KID` even
   while still listed. Removing it from `TAX_MAPPING_KEYS` has the same effect.
2. **Pause batch payouts** until step 4 is done. Batches fail closed anyway,
   with `MAPPING_REJECTED`, once the kid is revoked.
3. **Generate a new key**, make it the only active key, and re-sign the
   last-known-good mapping from version control with the **next** version
   number. Set `minMappingVersion` to that number so that an older mapping
   signed with the leaked key cannot come back.
4. **Audit receipts.** Run `verifyTaxReceiptChain` over the receipts issued
   since the suspected leak, and list those whose `kid` is the leaked kid.
   Compare each withholding with the last-known-good mapping, and correct and
   refile any that differ.
5. Resume payouts and write the incident report.

## Verifying the receipt chain

```ts
import { verifyTaxReceiptChain } from './index';

const result = await verifyTaxReceiptChain(receipts); // from genesis
// or continue from a stored head:
const next = await verifyTaxReceiptChain(newReceipts, { digest: storedHead, sequence: storedSequence });
if (!result.ok) {
  // result.brokenAt is the index of the first receipt that is missing, out of order or edited
}
```

## Tests

```sh
make test-tax-jurisdiction-mapping
```
