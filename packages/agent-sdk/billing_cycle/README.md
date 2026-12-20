# Billing Cycle with Jurisdictional Routing

Schedules recurring billing cycles with exact `bigint` minor-unit math, regional rail/vault routing, compliance jurisdiction screening, and signed escrow cycle commitments (#1757).

## Components

- **SDK billing cycle router (`packages/agent-sdk/billing_cycle/index.ts`)**:
  - `computeBillingCycleWindow`: UTC monthly/quarterly/annual scheduling with month-end clamping (e.g. Jan 31 → Feb 28/29).
  - `routeBillingCycle`: maps ISO-3166 alpha-2 jurisdictions to regional clusters, data residency zones, settlement rails (`ach`, `sepa`, `faster_payments`, `pix`, `stellar_usdc`), currencies, escrow vaults, and tax basis points, rejecting sanctioned/blocked countries (`JURISDICTION_BLOCKED`) and failing closed in `strictJurisdiction` mode.
  - `prorateMinorUnits` & `computeTaxMinor`: exact `bigint` minor-unit arithmetic with half-up rounding.
- **Escrow cycle coordinator (`contracts/escrow/billing_cycle.ts`)**:
  - `EscrowBillingCycleRouter`: enforces per-subscription idempotency & monotonic cycle ordering, signs HMAC-SHA256 `EscrowCycleCommitment` receipts (`verifyCycleCommitment` with `timingSafeEqual`), and enforces legal escrow settlement transitions (`scheduled → funded → settled | disputed → refunded`).

## Running Tests

```bash
npx vitest run packages/agent-sdk/billing_cycle/index.test.ts \
  contracts/escrow/billing_cycle.test.ts
```
