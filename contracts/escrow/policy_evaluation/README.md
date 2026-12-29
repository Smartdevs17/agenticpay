# Self-Serve Escrow Policy Evaluation (`contracts/escrow/policy_evaluation`)

Self-serve escrow policy evaluation layer built directly on top of the shared policy evaluator (`packages/agent-sdk/policy_evaluation`) and base escrow release gate (`contracts/escrow/policy_evaluation.ts`).

## Capabilities

- **Tier Baseline Policies (`buildSelfServeTierPolicy`)**: Deterministic, validated baseline policies for `sandbox`, `starter`, `growth`, and `enterprise` self-serve tiers with optional destination allowlists and custom rules.
- **Unified Self-Serve Evaluation (`evaluateSelfServeEscrowFlow`)**: Evaluates escrow binding/lifecycle gates, tier baselines, and optional tenant custom policies in one non-short-circuiting pass.
- **Actionable Remediation Hints (`buildRemediationHints`)**: Maps every violation code to a structured self-serve remediation action (`UPGRADE_TIER`, `REDUCE_AMOUNT`, `USE_ALLOWED_CURRENCY`, `ALLOWLIST_DESTINATION`, `RENEW_ESCROW`, etc.).
- **Bounded Batch Preflight (`evaluateSelfServeEscrowBatch`)**: Evaluates up to `MAX_SELF_SERVE_BATCH_SIZE` (50) self-serve requests with per-item fault isolation.
- **Observability (`createSelfServeEscrowTelemetry`)**: Emits structured JSON log events (`self_serve_escrow_policy.allowed`, `.denied`, `.invalid`, `.batch_completed`) with `traceId`, `tenantId`, `flowId`, `durationMs`, and in-memory metric counters. Telemetry sink failures never interrupt evaluation.

## Usage

```ts
import {
  createSelfServeEscrowTelemetry,
  evaluateSelfServeEscrowFlow,
} from './index';

const telemetry = createSelfServeEscrowTelemetry();
const decision = evaluateSelfServeEscrowFlow(
  {
    tenantId: 'tenant_acme',
    flowId: 'flow_checkout_01',
    tier: 'starter',
    nowSeconds: Math.floor(Date.now() / 1000),
    escrow: {
      escrowId: 'esc_123',
      status: 'funded',
      recipient: 'acct_merchant_1',
      amountMinor: '50000',
      currency: 'USD',
      deadline: Math.floor(Date.now() / 1000) + 600,
    },
    intent: {
      paymentId: 'pay_123',
      amountMinor: '50000',
      currency: 'USD',
      destination: 'acct_merchant_1',
      createdAt: Math.floor(Date.now() / 1000),
    },
  },
  { telemetry },
);
```

## Testing

```bash
npx vitest run contracts/escrow/policy_evaluation/index.test.ts
```
