# Payment Preview & Human-in-the-Loop (HITL) Review DSL

Deterministic payment preview policy parser, digest generator, and human-in-the-loop review state machine (`#1722`).

## Policy DSL

```text
# Comments start with '#'
rule high_value   when amount>=100000 currency=USD -> require_review reviewers=2 sla=4h
rule cross_border when cross_border=true channel=wire -> require_review reviewers=1 sla=2h
rule high_risk    when risk>=90 -> block reason=high_risk_score
default           -> auto_approve
```

### Supported Conditions
- `amount>=<minor>` / `amount<=<minor>` — integer minor units (e.g. cents) evaluated against `subtotalMinor + feeMinor + taxMinor`.
- `currency=<ISO3>` — 3-letter uppercase ISO currency code.
- `risk>=<0..100>` / `risk<=<0..100>` — risk score bounds.
- `cross_border=true|false` — cross-border transfer flag.
- `channel=card|ach|wire|crypto|wallet` — payment rail.

### Supported Actions
- `auto_approve` — immediately enters `approved` state.
- `require_review [reviewers=1..5] [sla=5m..7d]` — enters `pending_review` until distinct human reviewers reach quorum.
- `block [reason=<code_token>]` — enters `blocked` state; cannot be executed.

## Integrity & State Machine

1. `createPaymentPreview(policy, input, hooks)` computes `totalMinor`, evaluates rules in declaration order, and generates a canonical SHA-256 `previewDigest` via Web Crypto.
2. `recordReviewDecision(preview, decision, hooks)` enforces:
   - `expectedDigest === preview.previewDigest` (`DIGEST_MISMATCH` / HTTP 409) so terms cannot drift between preview and approval.
   - Distinct reviewers (`DUPLICATE_REVIEWER` / HTTP 409).
   - Expiry check (`PREVIEW_EXPIRED` / HTTP 410).
   - Single rejection short-circuits to `rejected`; reaching `requiredReviewers` approvals transitions to `approved`.
3. `canExecutePreview(preview, now)` acts as the execution gate prior to settlement.

## Edge Worker Integration

`workers/src/jobs/payment_preview.ts` runs on a schedule to sweep open `pending_review` previews, independently re-verify every `previewDigest`, expire overdue previews, and deduplicate SLA breach escalations in KV.
