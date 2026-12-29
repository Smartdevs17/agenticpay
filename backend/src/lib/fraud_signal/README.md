# Fraud Signal Batch Evaluation (`partial-failure` semantics)

Implements issue **#1718** on top of the canonical signal vocabulary and normalisation engine in `packages/agent-sdk/fraud_signal`.

## Design

- **Zero duplicated domain rules**: Every incoming payload (risk-service ratio shape or receipt basis-points shape) is normalised via `normaliseFraudSignal` from `packages/agent-sdk/fraud_signal`.
- **Per-item fault isolation**: Validation errors, duplicate `signal.id` values within a batch, evaluator exceptions, and per-item timeouts are captured as structured `FraudSignalItemFailure` outcomes without aborting healthy signals.
- **Deterministic partial-failure status**:
  - `succeeded`: all items succeeded.
  - `partial_failure`: at least one item succeeded and at least one failed.
  - `failed`: all items failed.
- **Selective retry**: `extractRetryableFraudSignals(result, rawSignals)` isolates only transient failures (`evaluator_error`, `evaluator_timeout`) so callers never re-run already-succeeded or permanently invalid payloads.
- **Observability**: `FraudSignalBatchTelemetry` emits structured `onLog`, `onMetric`, and `onTrace` events with `traceId`, safely isolated so observer failures never break evaluation.

## Usage

```ts
import {
  FraudSignalBatchProcessor,
  extractRetryableFraudSignals,
} from './index';

const processor = new FraudSignalBatchProcessor({
  concurrency: 10,
  itemTimeoutMs: 5_000,
});

const result = await processor.evaluateBatch(rawSignals, { traceId: 'req-123' });
if (result.status === 'partial_failure') {
  const retryQueue = extractRetryableFraudSignals(result, rawSignals);
  // Re-submit retryQueue.map((item) => item.raw)
}
```

## Developer Portal Integration

`developer-portal/components/fraud_signal.ts` exposes `createPortalFraudSignalBatchController()` to render status banners (`success` / `warning` / `danger`), tabular success/failure rows, selective `retryFailed(...)`, and telemetry inspection directly in the portal.
