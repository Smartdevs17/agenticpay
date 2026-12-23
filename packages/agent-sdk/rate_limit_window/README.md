# Rate-limit window with partial-failure semantics

Sliding-window batch rate limiting and developer-portal inspection endpoints live under:

- `packages/agent-sdk/rate_limit_window/index.ts` — `SlidingRateLimitWindow`, `InMemoryRateLimitWindowStore`, and structured `rate_limit_window.*` telemetry
- `developer-portal/app/rate_limit_window.ts` — `evaluateRateLimitBatch` and `inspectRateLimitWindow` Web API handlers

## Partial-failure semantics

- Each key in a batch is evaluated independently so exhausted buckets or per-key store errors never abort healthy sibling items.
- Batch responses return `200` (`allowed`), `207` (`partial_failure`), `429` (`throttled`), or `503` (`degraded`), along with `retryableItemIds`, `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `Retry-After` headers.
- Store failures default to `fail_closed` (`degraded`, `retryable: true`) and optionally support `fail_open`.

## Tests

- `packages/agent-sdk/rate_limit_window/index.test.ts`
- `developer-portal/app/rate_limit_window.test.ts`
