# Tax Jurisdiction Mapping with Signed Audit Trail

Resolves deterministic indirect tax jurisdictions (VAT, GST, US sales tax, consumption tax) and appends every decision to an immutable, SHA-256 hash-chained, HMAC-SHA256 signed audit trail. Introduced in #1704.

## Capabilities

- **Deterministic Jurisdiction Resolution:** Supports country-level and sub-national rules (e.g. `US-CA`, `US-NY`, `US-TX`, `US-OR`, `US-DE`, `CA-ON`, `CA-QC`, `DE`, `FR`, `NL`, `IE`, `ES`, `IT`, `GB`, `CH`, `JP`, `KR`, `SG`, `AU`, `AE`) plus runtime custom rule registration.
- **Tax Treatments:**
  - `standard` — applies jurisdiction standard rate or `productCategory` override (`digital_services`, `saas`, `physical_goods`, `financial_services`, `educational`).
  - `reverse_charge` — 0% tax collected on cross-border B2B transactions when the jurisdiction supports reverse charge and a valid `buyerTaxId` is supplied.
  - `exempt` — 0% tax when a `taxExemptCertificateId` is provided.
  - `zero_rated` / `no_tax` — 0% tax for zero-rated categories or non-taxing jurisdictions (e.g. `US-OR`, `US-DE`).
- **Exact Integer Minor-Unit Math:** Computes tax in integer basis points (`10_000 bps = 100%`) with deterministic half-up rounding to avoid floating-point drift.
- **Location Evidence & Conflict Detection:** Records billing, IP (`cf-ipcountry`), and payment-method countries, flagging `locationConflict: true` whenever evidence disagrees.
- **Cryptographically Signed Hash-Chained Audit Trail:**
  - Built exclusively on Web Crypto (`crypto.subtle` SHA-256 + HMAC-SHA256) for Cloudflare Workers and Node.js 20+ compatibility.
  - Every entry links `prevHash` -> `payloadHash` (canonical sorted-key JSON) -> `entryHash` -> `signature` (`keyId`-tagged).
  - Supports seamless key rotation via `rotateSigningKey()` while preserving verification of historical entries.
- **Idempotency & Observability:** Deduplicates retries per `(tenantId, idempotencyKey)`, emits structured telemetry events (`tax_jurisdiction.*`), attaches `X-Trace-Id`, `X-Audit-Entry-Hash`, and `X-Audit-Signature` headers, and exposes live counters via `getMetrics()`.

## Worker Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/v1/tax/jurisdiction/map` | Resolve jurisdiction, compute tax, and append signed audit entry |
| `GET` | `/api/v1/tax/jurisdiction/audit` | Export paginated signed audit trail, `headHash`, and metrics |
| `POST` | `/api/v1/tax/jurisdiction/audit/verify` | Verify live or submitted audit trail integrity and HMAC signatures |

## Verification

`verifyTaxAuditChain(entries, keyRing)` independently validates:
1. Monotonic sequence numbers (`1..N`)
2. Genesis and `prevHash` chain continuity
3. Canonical JSON `payloadHash` integrity
4. `entryHash` preimage integrity
5. Constant-time HMAC-SHA256 signature verification against the configured `keyRing`
