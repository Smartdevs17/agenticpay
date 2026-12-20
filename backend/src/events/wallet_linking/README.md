# Wallet Linking with Partial-Failure Semantics (#1739)

Links one or more external wallets to an account with per-wallet isolation so
transient or validation failures on individual wallets do not abort valid ones.

- `packages/payment-types/wallet_linking.ts`: Shared request/response types,
  address/signature validation, retryable vs terminal error classification, and
  HTTP `207 Multi-Status` partial-failure outcome aggregation.
- `backend/src/events/wallet_linking/index.ts`: `WalletLinkingService` with
  idempotent already-linked detection, ownership verification adapter, and
  structured `wallet_linking.*` events.
