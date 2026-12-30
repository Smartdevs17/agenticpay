# Self-Serve Policy Evaluation (`contracts/escrow/policy_evaluation`)

Production policy evaluation layer for self-serve payment and escrow flows (`#1719`).

## Architecture

This module composes two existing primitives without duplicating rule logic:

1. **Shared Policy Engine** (`packages/agent-sdk/policy_evaluation`): validates and evaluates versioned `PolicyDocument` rules (`max_amount`, `min_amount`, `allowed_currencies`, `allowed_destinations`, `time_window`, `velocity`).
2. **Escrow Release Gate** (`contracts/escrow/policy_evaluation.ts`): enforces escrow status, expiration deadline, and recipient/amount/currency binding.
3. **Self-Serve Contract Layer** (`contracts/escrow/policy_evaluation/index.ts`): adds tier-bounded guardrails (`sandbox`, `starter`, `growth`, `enterprise`), rolling 24-hour volume and transaction count ceilings, destination verification, step-up manual review thresholds (`allow` / `require_review` / `deny`), actionable self-serve remediation hints, deterministic audit fingerprints (`sspe_*`), and dry-run batch simulation.
4. **Backend Service Layer** (`backend/src/lib/policy_evaluation.ts`): provides tenant policy storage with monotonic version checks, rolling history tracking, bounded audit trails, structured JSON logs, metrics counters/latency snapshots, and trace span recording.

## Fail-Closed Guarantees

- Malformed tenant policies, tier ceiling escalations (`overrideGuardrails` exceeding the tier ceiling), invalid requests, or invalid intents throw typed errors (`SelfServePolicyError` / `PolicyEvaluationError`) rather than defaulting to `allow`.
- Missing tenant policies in the backend service return an explicit `deny` / `TENANT_POLICY_NOT_FOUND` outcome (never silently bypassed).
- `escrow_release` flows without an attached `EscrowRecord` are rejected with `ESCROW_REQUIRED`.
- Dry-run evaluations (`dryRun: true`) and draft simulations (`previewDraftPolicy`) never mutate rolling history or velocity counters.

## Observability

`SelfServePolicyEvaluator` emits:
- **Structured logs**: `self_serve_policy.evaluated`, `self_serve_policy.denied`, `self_serve_policy.review_required`, `self_serve_policy.error`, `self_serve_policy.updated`, `self_serve_policy.previewed`.
- **Metrics snapshot**: totals by outcome, flow, tier, violation code, dry-run count, error count, and evaluation latency (`totalDurationMs`, `maxDurationMs`, `lastDurationMs`).
- **Traces**: per-evaluation spans (`self_serve.policy.evaluate`, `self_serve.policy.preview`) with `traceId`, `tenantId`, `flow`, `outcome`, and `auditFingerprint`.

## Testing

```bash
npx vitest run contracts/escrow/policy_evaluation/index.test.ts backend/src/lib/policy_evaluation.test.ts
```
