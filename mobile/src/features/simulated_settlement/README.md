# Simulated Settlement with HITL Review (`mobile/src/features/simulated_settlement`)

Exact minor-unit settlement simulator with risk-triggered human-in-the-loop (HITL) review (#1758).

## Safeguards

- Exact `bigint` fee and net amount arithmetic (rounded up so net never exceeds gross).
- Automatic HITL escalation when `grossAmountMinor >= reviewThresholdMinor`, `crossBorder`, or `firstTimeBeneficiary` is set.
- Four-eyes separation (`reviewerId !== requestedBy`), mandatory rejection rationale, TTL expiry enforcement, and immutable terminal states.
- Companion operator review queue in `developer-portal/components/simulated_settlement.ts`.
