# Fiat On-Ramp for High-Volume Tenants

Production fiat-to-crypto on-ramp job and receipt-chain contract designed for high-volume institutional and enterprise tenants. Introduced in #1720.

## Capabilities

- **Tiered Tenant Controls (`standard`, `growth`, `enterprise`, `high_volume`):** Enforces KYC verification, rail allowlists (`fednow`, `sepa_instant`, `ach_same_day`, `fps`, `wire`, `card`), per-order min/max bounds, rolling 24-hour volume caps, per-minute burst rate limits, and volume-discounted basis-point fees (`25 bps` for `high_volume`).
- **Exact Integer & `BigInt` Settlement Math:** Computes fiat fees in integer basis points (`computeFeeMinor`) with half-up rounding and converts net fiat minor units into digital asset base units (`computeAssetAmountUnits`) via `BigInt` with zero floating-point drift.
- **Multi-Provider Failover & Circuit Breaker:** Routes orders across healthy `FiatOnRampProviderAdapter` instances ordered by priority and fee, fails over automatically on provider error, opens a provider circuit after `circuitBreakerThreshold` consecutive failures, and auto-recovers after `circuitBreakerCooldownMs`.
- **Idempotency & High-Volume Batch Intake:** Deduplicates retries per `(tenantId, idempotencyKey)` and supports partial-failure-isolated batch submission (`submitBatch`).
- **Cryptographic Receipt-Chain Anchoring:** Anchors every settled order into a tenant-scoped SHA-256 hash-linked receipt chain (`contracts/receipt_chain/fiat_on_ramp.ts`) verifiable via `verifyFiatOnRampReceiptChain()`.
- **Observability Hooks:** Emits structured telemetry events (`fiat_on_ramp.*`), exposes live operational & provider-circuit counters via `getMetrics()`, and propagates `X-Trace-Id`, `X-Receipt-Digest`, and `X-OnRamp-Provider` HTTP headers.

## Worker Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/v1/fiat-on-ramp/orders` | Submit a single idempotent fiat on-ramp order |
| `POST` | `/api/v1/fiat-on-ramp/orders/batch` | Submit a high-volume batch with partial-failure isolation (`201` / `207`) |
| `GET` | `/api/v1/fiat-on-ramp/receipts?tenantId=<id>` | Retrieve and cryptographically verify a tenant's receipt chain |
| `GET` | `/api/v1/fiat-on-ramp/metrics` | Inspect live volume, settlement, failover, and circuit-breaker metrics |
