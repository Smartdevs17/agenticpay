# Fraud Signal with Graceful Degradation

Implements end-to-end batch payout fraud signal evaluation across the Python ML service (`ml-service/app/fraud_signal/__init__.py`) and the TypeScript batch payout contract (`contracts/batch_payout/fraud_signal.ts`) using shared wire format `agenticpay.batch-payout.fraud-signal/v1`.

## Degradation Ladder

| Mode | Condition | Behavior |
| --- | --- | --- |
| `full` | All configured signal providers return valid finite scores in `[0, 1]` | Weighted average score, `confidence = 1.0` |
| `partial` | Optional provider(s) fail/timeout/circuit-open, but healthy weight coverage `>= min_coverage_ratio` (`0.50`) | Re-normalized score + conservative uncertainty uplift; high-value payouts (`>= $10,000`) never auto-approve |
| `heuristic_fallback` | All providers fail or healthy coverage `< min_coverage_ratio` | Deterministic local rule-based score (`compute_heuristic_score` / `computeLocalHeuristicScore`), bounded confidence (`0.45`), high-value fail-safe review |
| `fail_safe_review` | Any `required` provider is unavailable or heuristic fallback is disabled | Forces `review` (or `block` if score `>= block_threshold`), never `approve` |

## Observability & Circuit Breaking

- **Per-provider & gate circuit breakers** open after consecutive failures and auto-probe after cooldown using an injectable clock.
- **Structured telemetry events** (`fraud_signal.evaluated`, `fraud_signal.provider_degraded`, `fraud_signal.circuit_opened`, `fraud_signal.circuit_closed`, `fraud_signal.fallback_activated`, `fraud_signal.batch_evaluated`) carry `correlation_id` and `trace_id`.
- **In-memory metrics** expose counts by degradation mode, decision, provider errors, and circuit opens via `get_metrics()` / `getMetrics()`.

## Local Verification

```bash
python -m unittest ml-service/app/fraud_signal/test_fraud_signal.py
npx vitest run contracts/batch_payout/fraud_signal.test.ts
npm run test:docs
```
