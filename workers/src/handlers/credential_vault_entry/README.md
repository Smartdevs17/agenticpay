# Credential Vault Entry with Staged Rollout

Implements sealed credential vault ingestion behind a deterministic staged rollout (`disabled` → `canary` → `percentage` → `ga`) with emergency kill-switch and plaintext-secret rejection (#1759).

## Components

- **Edge handler (`workers/src/handlers/credential_vault_entry/index.ts`)**: Dependency-free cohort evaluator (`evaluateStagedRollout`) using deterministic FNV-1a bucketing, plus envelope validator (`normalizeCredentialVaultEntry`) that blocks accidental plaintext secrets (Stripe keys, PEM private keys, Stellar `S...` seeds, GitHub/AWS tokens) and never logs ciphertext.
- **Backend middleware & versioned store (`backend/src/middleware/credential_vault_entry.ts`)**:
  - `CredentialVaultEntryStore`: stores versioned sealed envelopes with SHA-256 fingerprints, idempotent replay by `idempotencyKey`, monotonic `keyVersion` rotation, revocation, guarded rollout stage transitions (with instant rollback to `disabled`), and explicit scope-gated `revealForAuthorizedService`.
  - `createCredentialVaultEntryMiddleware`: Express-compatible middleware setting `X-Vault-Rollout-Stage`, `X-Vault-Rollout-Decision`, and `X-Vault-Rollout-Bucket`, returning `503` when disabled/kill-switched, `403` when outside the active rollout cohort or denylisted, and `422` when a write payload fails envelope validation or contains plaintext secrets.

## Observability

Both modules emit structured JSON events (`credential_vault.rollout_evaluated`, `credential_vault.entry_validated`, `credential_vault.entry_rejected`, `credential_vault.stage_changed`, `credential_vault.middleware_blocked`) and maintain in-memory counter snapshots without ever logging secret material.

## Running Tests

```bash
npx vitest run workers/src/handlers/credential_vault_entry/index.test.ts \
  backend/src/middleware/__tests__/credential_vault_entry.test.ts
```
