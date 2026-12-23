# High-Volume Tenant Fiat On-Ramp Rollout (`#1720`)

Implements chunked, quota-enforced fiat on-ramp execution for `high_volume` and `enterprise` tenants (`workers/src/jobs/fiat_on_ramp`) with tamper-evident receipt-chain attestation (`contracts/receipt_chain/fiat_on_ramp.ts`).

## Key Capabilities
- Tiered tenant rollout policy (corridor allowlist, per-order cap, daily UTC volume cap, chunk size, bounded concurrency).
- Deterministic multi-provider failover per chunk and idempotency-key replay protection.
- SHA-256 hash-linked receipt chain recording every settled on-ramp order and verifying chain integrity.
