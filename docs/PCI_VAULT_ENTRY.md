# PCI vault entry

PCI vault entry logic is split between the mobile app and the backend webhook
receiver, both using strategy-pattern dispatch.

## Mobile: `mobile/src/features/PCI_vault_entry`

`createPciVaultEntry(input)` dispatches on `input.kind`:

| Kind | Validation | Result |
| --- | --- | --- |
| `card` | Luhn check, supported brand and length, future expiry, CVV length for the brand | brand, last4, masked display string, vault payload |
| `bank_account` | 4-17 digit account number, 9 digit routing number, holder name | last4, masked string, vault payload |

Raw values (PAN, CVV, account number) appear only in `vaultPayload`. The
returned model and the `pci_vault_entry.*` events contain only non-sensitive
labels. Custom strategies can be added with `PciVaultEntryRegistry.register`.

## Backend: `backend/src/webhooks/PCI_vault_entry.ts`

`PciVaultWebhookReceiver` verifies signed vault webhooks and dispatches by
event type:

| Type | Effect |
| --- | --- |
| `vault.token.created` | Store token reference (`tokenId`, `kind`, `brand`, `last4`, `customerId`) |
| `vault.token.revoked` | Mark an existing token revoked |

- Signature header: `x-pci-vault-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`.
  Secrets come from `PCI_VAULT_WEBHOOK_SECRETS` (comma separated, at least 32
  characters). Deliveries older than 300 s are refused.
- Payloads that contain raw card or bank fields (`pan`, `cvv`, `card_number`,
  `account_number`, `routing_number`, `iban`, and similar) at any depth are
  refused with `422 SENSITIVE_FIELD_REJECTED`.
- Event ids are processed once; a retry returns the original result with
  `duplicate: true`.
- Response codes: `200` applied, `400` invalid JSON or unknown event, `401`
  bad signature, `404` unknown token, `409` token exists, `413` body too
  large, `422` invalid fields or sensitive field, `503` unconfigured.
- Logs one JSON line per decision (`pci_vault_entry.applied`,
  `pci_vault_entry.refused`, `pci_vault_entry.duplicate`,
  `pci_vault_entry.signature_rejected`, `pci_vault_entry.unknown_event`) and
  keeps counters in `receiver.metrics`.

## Tests

- `mobile/src/features/PCI_vault_entry/index.test.ts`
- `backend/src/webhooks/__tests__/PCI_vault_entry.test.ts`
