# Fraud Signal Evaluator with Partial-Failure Semantics (`#1718`)

Aggregates fraud signals from independent risk providers in parallel (`backend/src/lib/fraud_signal`) and projects status cards for the developer portal (`developer-portal/components/fraud_signal.ts`).

## Partial-Failure Semantics
- **Full:** All providers respond within timeout; weighted composite score drives `allow` / `review` / `block`.
- **Degraded Partial:** Non-critical providers fail or time out while quorum holds; applies configurable uncertainty penalty and flags `partial_provider_failure`.
- **Fail Closed:** Any `critical` provider fails or quorum drops below `minQuorum`; immediately blocks and records provider diagnostics.
