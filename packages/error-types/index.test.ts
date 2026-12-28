import { describe, expect, it, vi } from 'vitest';
import {
  GrpcStatus,
  createErrorEnvelopeAdapter,
  fromGrpcErrorEnvelope,
  fromRestErrorEnvelope,
  normalizeToCanonicalError,
  type ErrorEnvelopeTelemetryEvent,
} from './index';

describe('packages/error-types unified REST and gRPC adapter (#1629)', () => {
  it('maps canonical ERR_* and legacy codes deterministically across HTTP and gRPC', () => {
    const adapter = createErrorEnvelopeAdapter();

    const auth = adapter.normalize({ code: 'UNAUTHORIZED', requestId: 'req-1' });
    expect(auth.code).toBe('ERR_AUTH_UNAUTHENTICATED');
    expect(auth.httpStatus).toBe(401);
    expect(auth.grpcCode).toBe(GrpcStatus.UNAUTHENTICATED);
    expect(auth.grpcStatus).toBe('UNAUTHENTICATED');
    expect(auth.retryable).toBe(false);

    const rate = adapter.normalize({
      code: 'ERR_RATE_LIMIT_EXCEEDED',
      retryAfterSeconds: 15.2,
      requestId: 'req-2',
      traceId: 'trace-99',
    });
    expect(rate.httpStatus).toBe(429);
    expect(rate.grpcCode).toBe(GrpcStatus.RESOURCE_EXHAUSTED);
    expect(rate.retryable).toBe(true);
    expect(rate.retryAfterSeconds).toBe(16);
  });

  it('round-trips REST <-> gRPC envelopes preserving violations, retryAfter, requestId, and details', () => {
    const adapter = createErrorEnvelopeAdapter({ domain: 'payments.agenticpay.io' });
    const rest = adapter.toRest({
      code: 'ERR_VALIDATION_FAILED',
      message: 'Amount must be positive',
      requestId: 'req-val-7',
      traceId: 'tr-val-7',
      details: {
        tenantId: 't_42',
        issues: [{ path: ['amount', 'value'], message: 'Must exceed zero', code: 'too_small' }],
      },
    });

    expect(rest.error.status).toBe(400);
    expect(rest.error.grpcStatus).toBe('INVALID_ARGUMENT');
    expect(rest.error.fieldViolations).toEqual([
      { field: 'amount.value', description: 'Must exceed zero', code: 'too_small' },
    ]);

    const grpc = adapter.restToGrpc(rest);
    expect(grpc.code).toBe(GrpcStatus.INVALID_ARGUMENT);
    expect(grpc.metadata['x-error-code']).toBe('ERR_VALIDATION_FAILED');
    expect(grpc.metadata['x-request-id']).toBe('req-val-7');
    expect(grpc.details.some((d) => d['@type'] === 'type.googleapis.com/google.rpc.BadRequest')).toBe(true);

    const roundTrippedRest = adapter.grpcToRest(grpc);
    expect(roundTrippedRest.error.code).toBe('ERR_VALIDATION_FAILED');
    expect(roundTrippedRest.error.message).toBe('Amount must be positive');
    expect(roundTrippedRest.error.requestId).toBe('req-val-7');
    expect(roundTrippedRest.error.traceId).toBe('tr-val-7');
    expect(roundTrippedRest.error.fieldViolations).toEqual([
      { field: 'amount.value', description: 'Must exceed zero' },
    ]);
    expect(roundTrippedRest.error.details?.tenantId).toBe('t_42');
  });

  it('redacts sensitive detail keys, clamps invalid retryAfter, and handles malformed envelopes safely', () => {
    const events: ErrorEnvelopeTelemetryEvent[] = [];
    const logger = { warn: vi.fn(), error: vi.fn() };
    const metrics = { increment: vi.fn() };
    const endSpan = vi.fn();
    const tracer = { startSpan: vi.fn(() => ({ setAttribute: vi.fn(), end: endSpan })) };

    const adapter = createErrorEnvelopeAdapter({
      logger,
      metrics,
      tracer,
      clock: () => 1_700_000_000_000,
      onEvent: (ev) => events.push(ev),
    });

    const grpc = adapter.toGrpc({
      code: 'ERR_BLOCKCHAIN_TRANSACTION_FAILED',
      retryAfterSeconds: 999_999,
      details: {
        provider: 'stellar-rpc',
        apiKey: 'sk_live_super_secret',
        nested: { privateKey: 'S123456', ledger: 88 },
      },
    });

    expect(grpc.code).toBe(GrpcStatus.UNAVAILABLE);
    expect(grpc.metadata['retry-after-ms']).toBe(String(86_400 * 1000));
    const decoded = adapter.fromGrpc(grpc);
    expect(decoded.details).toEqual({
      provider: 'stellar-rpc',
      apiKey: '[REDACTED]',
      nested: { privateKey: '[REDACTED]', ledger: 88 },
    });
    expect(decoded.retryAfterSeconds).toBe(86_400);

    expect(logger.error).toHaveBeenCalled();
    expect(metrics.increment).toHaveBeenCalled();
    expect(endSpan).toHaveBeenCalled();
    expect(events.some((e) => e.event === 'error_envelope.redacted' && e.redactedFields === 2)).toBe(true);
    expect(adapter.getMetricsSnapshot().redactedFieldsTotal).toBe(2);

    expect(fromRestErrorEnvelope(null).code).toBe('ERR_INTERNAL');
    expect(fromGrpcErrorEnvelope('invalid').grpcCode).toBe(GrpcStatus.INTERNAL);
    expect(normalizeToCanonicalError({ grpcCode: GrpcStatus.DEADLINE_EXCEEDED }).descriptor.httpStatus).toBe(504);
    expect(normalizeToCanonicalError({ httpStatus: 501 }).descriptor.grpcCode).toBe(GrpcStatus.UNIMPLEMENTED);
  });
});
