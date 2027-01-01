# Escrow Self-Serve Policy Evaluation

Deterministic, fail-closed policy evaluation for self-serve escrow flows (`onboarding`, `checkout`, `payout`, `refund`, `subscription`).

## Design
- **Composes the shared evaluator**: delegates core rules (`min_amount`, `max_amount`, `allowed_currencies`, `allowed_destinations`, `time_window`, `velocity`) directly to `packages/agent-sdk/policy_evaluation` without duplicating rule logic.
- **Self-serve controls**:
  - Flow binding (`FLOW_MISMATCH`)
  - Actor allowlist (`ACTOR_NOT_ALLOWED`)
  - Destination denylist (`DESTINATION_BLOCKED`)
  - Rolling 24-hour volume ceiling in `bigint` minor units (`DAILY_VOLUME_EXCEEDED`)
  - Step-up verification threshold (`outcome: 'require_step_up'` until `stepUpVerified: true`)
- **Dry-run simulation**: `simulateSelfServePolicy(profile, inputs)` evaluates candidate policy changes across historical or sample intents before activation.
- **Backend integration**: `backend/src/lib/policy_evaluation.ts` wraps this contract module with versioned profile storage, HMAC-SHA256 signed decisions with TTL replay protection, and structured observability telemetry.
