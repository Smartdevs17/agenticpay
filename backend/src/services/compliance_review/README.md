# Batch payout compliance review

The service builds one review manifest per payout batch. It runs exactly one KYC, one AML and one sanctions check for each payout item and records the result in a SHA-256 digest-bearing manifest.

## Decision policy

- approve: every mandatory check passes for every item.
- review: at least one check warns or cannot complete (including timeout/provider error), and no check fails.
- reject: any check fails, or required evidence/manifest data is missing or malformed.

The batch decision is the strictest item decision: reject, then review, then approve. Callers must not release payouts on review or reject. This module produces a decision record; it does not itself move funds.

## Integration boundary

Pass provider-backed checks through the service's checks input. Each adapter receives a payout item and batch context. The service validates the complete check manifest, executes checks with timeouts, emits lifecycle events, updates optional counters and returns the manifest.

The existing runAutomatedComplianceChecks function evaluates aggregate platform posture using static/system metrics. It is not a per-recipient KYC, AML or sanctions decision API, so it is deliberately not used as transaction-level evidence. Provider services must be wired through the injected adapters at the payout orchestration boundary.

## Safety and limitations

Malformed items and missing/duplicate check definitions are rejected before execution. Runtime errors and timeouts become error results and require human review; they never approve a payout. Amounts remain integer minor-unit strings. Provider integrations, persistence, signature verification and payout release remain caller responsibilities.
