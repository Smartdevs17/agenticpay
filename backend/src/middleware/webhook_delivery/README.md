# Webhook Delivery & Fan-Out Middleware (`#1717`)

Production-ready webhook delivery engine and Express middleware for fan-out event distribution across tenant-scoped endpoints.

## Capabilities

- **SSRF-Safe Subscription Validation:** Enforces `https://`, forbids embedded URL credentials, and rejects loopback/private/link-local/metadata IP targets by default (`allowUnsafeUrls` is opt-in for local test harnesses).
- **Topic & Wildcard Routing:** Supports exact event names (`payment.settled`), prefix wildcards (`payment.*`), and catch-all (`*`) subscriptions per tenant.
- **HMAC-SHA256 Signing & Replay Protection:** Signs every outbound payload as `t=<unix_seconds>,v1=<hex_hmac>` over `${timestamp}.${rawBody}` and exposes `verifyWebhookDeliveryMiddleware` for timing-safe receiver verification with secret rotation and replay window enforcement (`300s` default).
- **Bounded-Concurrency Fan-Out:** Dispatches events concurrently with per-target isolation so a slow or failing endpoint never blocks healthy subscribers.
- **Idempotency, Retries & Circuit Breaker:** Deduplicates repeated `(eventId, subscriptionId)` deliveries, retries transient failures (`408`, `429` with `Retry-After`, `5xx`, network errors) with exponential backoff, fails fast on non-retryable `4xx`, and opens a per-subscription circuit breaker after consecutive failures.
- **Dead-Letter Queue (DLQ) & Replay:** Captures terminal delivery failures for inspection (`GET /dlq`) and targeted replay (`POST /dlq/:deliveryId/replay`).
- **Observability:** Emits structured JSON logs, Prometheus-ready counters/latency metrics (`GET /metrics`), and trace spans (`onSpan`) with `x-trace-id` / `x-request-id` propagation.

## Express Router Endpoints

| Method | Path | Description |
| --- | --- | --- |
| `POST` | `/subscriptions` | Register a tenant webhook subscription (secrets are redacted in responses) |
| `GET` | `/subscriptions` | List subscriptions (optional `?tenantId=...` filter) |
| `DELETE` | `/subscriptions/:id` | Remove a subscription |
| `POST` | `/dispatch` | Fan out an event (`200` all delivered, `207` partial failure, `502` all failed) |
| `GET` | `/dlq` | Inspect dead-lettered deliveries |
| `POST` | `/dlq/:deliveryId/replay` | Replay a dead-lettered delivery |
| `GET` | `/metrics` | Retrieve delivery counters and total latency metrics |

## Usage

```ts
import express from 'express';
import { createWebhookDeliveryRouter } from './middleware/webhook_delivery/index.js';

const app = express();
const { router, engine } = createWebhookDeliveryRouter({
  maxConcurrency: 10,
  onSpan: (span) => console.debug('trace', span),
});

app.use('/api/v1/webhook-delivery', router);
```
