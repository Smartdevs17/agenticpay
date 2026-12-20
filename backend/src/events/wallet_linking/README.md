# Wallet linking with partial-failure semantics

Multi-wallet linking contracts and isolated batch execution live under:

- `packages/payment-types/wallet_linking.ts` — chain address normalization (`stellar`, `evm`, `solana`), secret-material rejection, and `200`/`207`/`422` outcome aggregation
- `backend/src/events/wallet_linking/index.ts` — `WalletLinkingService`, `InMemoryWalletLinkStore`, bounded-concurrency verification, and structured `wallet_linking.*` events

## Partial-failure semantics

- Valid wallets in a batch are linked and persisted even when sibling entries fail validation, signature verification, ownership checks, or encounter transient RPC failures.
- Responses report `outcome` (`succeeded` `200`, `partial_failure` `207`, `failed` `422`), counts (`linkedCount`, `alreadyLinkedCount`, `failedCount`), and `retryableWalletIds` containing strictly transient errors (`PROVIDER_UNAVAILABLE`, `VERIFICATION_TIMEOUT`).
- Secret keys (`S...` Stellar seeds, 64-hex private keys, 12–24 word mnemonics) are refused with `SECRET_MATERIAL_REJECTED` and redacted in all responses and telemetry.

## Tests

- `packages/payment-types/wallet_linking.test.ts`
- `backend/src/events/wallet_linking/index.test.ts`
