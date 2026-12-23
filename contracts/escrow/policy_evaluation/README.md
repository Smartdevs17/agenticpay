# Self-Serve Policy Evaluation (`#1719`)

Evaluates self-serve escrow actions with deterministic deny-overrides rule resolution (`contracts/escrow/policy_evaluation`) and per-tenant backend policy service (`backend/src/lib/policy_evaluation.ts`).

## Key Capabilities
- Built-in safeguards for restricted jurisdictions, KYC gating, daily velocity caps, step-up amount thresholds, and minimum lockup durations.
- Tenant-customizable rulesets with dry-run simulation and recent decision audit log.
