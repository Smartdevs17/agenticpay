# Webhook Delivery with Fan-Out (`#1717`)

Tenant-scoped webhook delivery middleware and fan-out engine for reliable outbound event dispatch.

## Scope

- `backend/src/middleware/webhook_delivery/index.ts` — Core `WebhookDeliveryFanOutEngine`, HMAC-SHA256 signing & verification, SSRF-safe URL validation, wildcard event routing, bounded-concurrency fan-out, retry/backoff, circuit breaker, idempotent deduplication, dead-letter queue, observability metrics/logging, and Express middleware (`createWebhookDeliveryMiddleware`).
- `backend/src/webhooks/webhook_delivery.ts` — High-level `WebhookDeliveryService` with tenant endpoint registry, HTTP dispatch handler (`200` / `207` / `400` / `401` / `413` / `502`), and dead-letter redrive.

## Key Guarantees

1. **Per-Endpoint Isolation (`partial_failure`):** Failing or slow subscribers never block or cancel sibling deliveries. Mixed outcomes return `status: 'partial_failure'` (HTTP `207`).
2. **Bounded Concurrency:** Worker pool caps concurrent in-flight outbound requests (`maxConcurrency`, default `8`).
3. **HMAC-SHA256 Signing:** Every delivery carries `x-webhook-signature: t=<unix>,v1=<hex>`, `x-webhook-delivery-id`, `x-webhook-event-id`, `x-webhook-event-type`, and `x-trace-id`.
4. **Retries & Circuit Breaker:** Retries transient errors (`408`, `429`, `5xx`, network errors) with exponential backoff; skips retries on non-retryable `4xx`; opens per-endpoint circuit after consecutive failures and half-opens after cooldown.
5. **Replay Deduplication & Dead-Letter Redrive:** Already-delivered `(eventId, endpointId)` pairs are deduplicated on replay; exhausted deliveries are captured in the dead-letter queue for inspection and redrive.
6. **Observability:** Emits structured JSON logs and maintains live counters via `getMetrics()`.

## Verification

```bash
npx vitest run backend/src/middleware/webhook_delivery/index.test.ts backend/src/webhooks/webhook_delivery.test.ts
```
