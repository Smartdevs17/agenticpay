# PCI vault entry behind a feature flag

Feature-flag-gated rollout and Prisma token-reference persistence for PCI vault entry live under:

- `packages/plan-dsl/PCI_vault_entry/index.ts` — Plan DSL parser, consistent FNV-1a rollout evaluator, canonical digest, and sensitive-field guard
- `backend/prisma/PCI_vault_entry.ts` — `PciVaultEntryPrismaStore` and `InMemoryPciVaultPrismaDelegate` gated behind the `pci-vault-entry` feature flag (`backend/src/config/featureFlags.ts`)

## Plan DSL example

```text
flag pci-vault-entry
rollout percentage=25
allow tenant=merch_beta_1
deny tenant=merch_suspended
allow_kinds card,bank_account
max_tokens_per_customer 10
```

- **Fail-closed by default:** `pci-vault-entry` defaults to `disabled` (`strategy: 'none'`). Enable via `FEATURE_PCI_VAULT_ENTRY=true|<N>%` or runtime override.
- **Zero raw PCI scope:** Any raw card/bank field (`pan`, `cvv`, `card_number`, `account_number`, `routing_number`, `iban`, `pin`, etc.) at any nesting depth is rejected with `422 SENSITIVE_FIELD_REJECTED` before persistence.
- **Observability:** Structured JSON `pci_vault_entry_flag.*` events (`flag_denied`, `stored`, `replayed`, `revoked`, `quota_exceeded`, `rejected`) and counters via `store.events.snapshot()`.

## Tests

- `packages/plan-dsl/PCI_vault_entry/index.test.ts`
- `backend/prisma/PCI_vault_entry.test.ts`
