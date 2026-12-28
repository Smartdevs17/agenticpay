# Unified REST and gRPC Error Envelope Types (`packages/error-types`)

Shared transport-agnostic error taxonomy and bidirectional REST ⇄ gRPC envelope
adapter for AgenticPay (#1629), paired with `backend/src/lib/errorEnvelope.ts`.

## Design

- **Single Canonical Model (`CanonicalErrorDescriptor`)**: Normalizes legacy
  aliases (`UNAUTHORIZED`, `VALIDATION_ERROR`, `PAYMENT_ERROR`, etc.), `ERR_*`
  codes, HTTP status codes (`400`–`599`), and gRPC status codes (`0` `OK` to
  `16` `UNAUTHENTICATED`) into one typed descriptor carrying `code`, `category`,
  `httpStatus`, `grpcCode`, `grpcStatus`, `retryable`, `retryAfterSeconds`,
  `fieldViolations`, `requestId`, `traceId`, and redacted `details`.
- **REST Envelope (`RestErrorEnvelope`)**: Backwards-compatible superset of the
  `{ error: { code, message, status, details?, requestId?, retryAfter? } }`
  contract, enriched with `grpcCode`, `grpcStatus`, `retryable`, `traceId`, and
  structured `fieldViolations`.
- **gRPC Envelope (`GrpcErrorEnvelope`)**: Emits Google `google.rpc.Status`
  with typed `ErrorInfo`, `RetryInfo`, `BadRequest`, and `RequestInfo` details
  plus trailing metadata (`x-error-code`, `x-http-status`, `x-error-retryable`,
  `x-request-id`, `x-trace-id`, `retry-after-ms`).
- **Observability & Safety**: Sensitive keys (`password`, `secret`, `token`,
  `apiKey`, `authorization`, `privateKey`) are automatically redacted before
  leaving the adapter, and `logger`, `metrics`, `tracer`, and `onEvent` hooks
  record every translation and redaction.

## Usage

```ts
import { createErrorEnvelopeAdapter } from './index';

const adapter = createErrorEnvelopeAdapter({ domain: 'agenticpay.io' });
const grpcErr = adapter.toGrpc({
  code: 'ERR_RATE_LIMIT_EXCEEDED',
  retryAfterSeconds: 30,
  requestId: 'req_123',
});
const restErr = adapter.grpcToRest(grpcErr);
```
