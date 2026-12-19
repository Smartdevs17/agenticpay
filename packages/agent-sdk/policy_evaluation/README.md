# Shared policy evaluation

Dependency-free policy evaluator shared by the agent SDK and the escrow release
gate (`contracts/escrow/policy_evaluation.ts`).

- `index.ts` imports nothing and uses no clock or crypto, so it runs in Node,
  workers, browsers and wasm style targets.
- A policy is `{ version, rules }`. Rules are checked in order and every
  violation is returned in one pass (no short circuit).
- Malformed policies or intents throw `PolicyEvaluationError`; the engine never
  returns "allowed" for input it cannot validate.

## Rules

| Kind | Fields | Violation code |
| --- | --- | --- |
| `max_amount` | `amountMinor`, optional `currency` | `AMOUNT_TOO_HIGH` |
| `min_amount` | `amountMinor` | `AMOUNT_TOO_LOW` |
| `allowed_currencies` | `currencies` (1-16) | `CURRENCY_NOT_ALLOWED` |
| `allowed_destinations` | `destinations` (1-64) | `DESTINATION_NOT_ALLOWED` |
| `time_window` | `notBefore?`, `notAfter?` | `NOT_YET_VALID`, `EXPIRED` |
| `velocity` | `maxCount`, `windowSeconds` | `VELOCITY_EXCEEDED` |

Amounts are integer minor units (bigint or decimal string); the cap rule only
applies when its optional `currency` matches the intent currency.

## Escrow gate

`evaluateEscrowRelease(escrow, policy, intent, { nowSeconds, history, events })`
adds escrow checks before the shared decision:

- status must be `funded` or `disputed`
- `nowSeconds` must not pass `deadline`
- intent recipient, amount and currency must equal the escrow values

It returns the combined decision and emits `escrow_policy.allowed`,
`escrow_policy.denied` or `escrow_policy.invalid` JSON lines with counters.

Tests: `contracts/escrow/policy_evaluation.test.ts`.
