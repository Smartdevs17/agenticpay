# Session Refresh with Webhook Fan-Out

Implements session refresh rotation, refresh-token replay revocation, and isolated HMAC-signed webhook fan-out with backoff retries and dead-letter capture (#1754).

## Components

- **Shared types & refresh policy (`packages/payment-types/session_refresh.ts`)**:
  - `evaluateSessionRefreshWindow`: decides `refresh`, `keep`, `reject_expired`, or `revoke_replay` (when a stale generation is presented, triggering family revocation).
  - `validateSubscriber`: enforces HTTPS and blocks private/loopback SSRF endpoints and embedded URL credentials by default.
  - `buildSessionRefreshWebhookEnvelope`: creates normalized event envelopes for `session.refreshed`, `session.expired`, and `session.revoked_replay`.
- **Worker fan-out job (`workers/src/jobs/session_refresh/index.ts`)**:
  - `SessionRefreshFanoutJob`: isolates per-subscriber delivery failures, signs every payload with `x-agenticpay-session-signature` (`t=<unix>,v1=<hex>`), deduplicates delivered `(eventId, subscriberId)` pairs, schedules exponential backoff retries (`processDueRetries`), captures exhausted failures in `getDeadLetters()`, and emits structured JSON telemetry.

## Running Tests

```bash
npx vitest run packages/payment-types/session_refresh.test.ts \
  workers/src/jobs/session_refresh/index.test.ts
```
