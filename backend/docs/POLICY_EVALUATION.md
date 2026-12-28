# Policy-Evaluation Layer & Enforcement Boundary (`#1628`)

## Why Separate Decision from Enforcement?

Authorization, spend limits, jurisdictional rules, MFA step-up thresholds, and quota guards previously lived inline across route handlers and ad-hoc middleware. Splitting the **Policy Decision Point (PDP)** from the **Policy Enforcement Point (PEP)** isolates pure policy reasoning from Express transport mechanics:

- **PDP (`backend/src/services/policyEval.ts`)**: Pure, deterministic, zero-I/O evaluator that accepts a typed `PolicyEvaluationInput` (`subject`, `action`, `resource`, `environment`) and returns an immutable `PolicyDecision` with `effect`, `matchedRuleIds`, `decidingRuleId`, `reasonCodes`, `obligations`, and a rule-by-rule `trace`.
- **PEP (`backend/src/middleware/enforce.ts`)**: Express middleware that extracts canonical context from `Request`, delegates evaluation to `PolicyEvaluator`, executes obligations (`audit_log`, `rate_limit_header`, `redact_fields`, `require_step_up_mfa`, or custom handlers), attaches decision headers, supports `'dry_run'` shadow rollouts, and maps denials to unified `AppError` responses.

## Combining Algorithms & Domain Conditions

`createPolicyEvaluator(policySet, options)` supports:
- `deny-overrides`: Any matched `deny` rule overrides all `permit` matches.
- `permit-overrides`: Any matched `permit` rule overrides `deny` matches.
- `first-applicable`: Highest-priority (then declaration-order) matching rule decides.
- Declarative conditions: `rolesAny`, `rolesAll`, `scopesAll`, `requireSameTenant`, `requireOwnerOrRoles`, `allowedRegions`, `blockedRegions`, `maxAmountMinor`, `requireMfaAboveMinor`, `requiredFeatureFlag`, `minQuotaRemaining`, `activeWindowUtcHours`, and pure `predicate(input)`.

## Observability Hooks

- **PDP Metrics & Logs**: `policy.eval.total`, `policy.eval.duration_ms`, `policy.eval.indeterminate`, `policy.decision.evaluated`.
- **PEP Metrics, Headers & Logs**: `policy.enforce.total`, `policy.enforce.denied`, `policy.enforce.dry_run_would_deny`, `X-Policy-Decision`, `X-Policy-Version`, `X-Policy-Reason`, `X-Policy-Dry-Run`.
