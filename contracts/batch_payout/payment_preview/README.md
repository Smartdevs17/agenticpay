# Batch Payout Payment Preview (#1741)

Deterministic payout preview manifest and hash-chained audit trail:

- `contracts/batch_payout/payment_preview/index.ts`: Computes per-item net amounts,
  batch totals, canonical SHA-256 `previewDigest`, and an append-only hash-chained
  `auditTrail`.
- `backend/src/lib/payment_preview.ts`: Signs previews and audit heads with
  HMAC-SHA256, enforces expiration, and persists audit transitions.
