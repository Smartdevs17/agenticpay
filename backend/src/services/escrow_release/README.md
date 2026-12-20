# Escrow release with jurisdictional routing

Escrow release execution and structured telemetry live under:

- `backend/src/services/escrow_release/index.ts` — `JurisdictionalEscrowRouter`, `EscrowReleaseService`, and `InMemoryEscrowReleaseStore`
- `backend/src/events/escrow_release.ts` — `EscrowReleaseEventBus` and `createEscrowReleaseEventSink`

## Routing precedence

1. **Blocked jurisdictions (fail-closed):** Any country or subdivision listed in `blockedJurisdictions` is refused immediately with `403 JURISDICTION_BLOCKED`.
2. **Subdivision rule:** Exact `CC-SUB` match (e.g. `US-NY`).
3. **Country rule:** Exact ISO-3166 alpha-2 country match (e.g. `US`, `GB`, `SG`).
4. **Regional group rule:** Membership match (e.g. `DE` -> `EEA`).
5. **Default fallback:** Optional `default` rule; if omitted, unmapped jurisdictions fail closed with `422 UNSUPPORTED_JURISDICTION`.

Jurisdiction signals (`taxId`, `billingAddress`, `shippingAddress`, `customerDeclared`, `ipGeo`) reuse `TaxJurisdictionResolver` from `backend/src/events/tax_jurisdiction_mapping`.

## Safety guarantees

- **Compliance threshold holds:** Amounts exceeding `maxAutoReleaseMinor` for the matched jurisdiction transition to `held_for_review` without dispatching to a settlement rail.
- **Idempotency & single-release protection:** Identical retries with the same `idempotencyKey` replay the cached decision (`replayed: true`); payload mismatches raise `409 IDEMPOTENCY_CONFLICT`; releasing an already-released `escrowId` under a new key raises `409 ESCROW_ALREADY_RELEASED`.
- **Safe retry on rail failure:** Transient rail dispatch errors (`502 RAIL_DISPATCH_FAILED`) do not mark the escrow released so callers can safely retry.

## Observability

Every release emits structured JSON events (`escrow_release.routed`, `escrow_release.released`, `escrow_release.held`, `escrow_release.blocked`, `escrow_release.replayed`, `escrow_release.failed`) and increments per-event counters on `service.events.snapshot()`.

## Tests

- `backend/src/services/escrow_release/index.test.ts`
- `backend/src/events/escrow_release.test.ts`
