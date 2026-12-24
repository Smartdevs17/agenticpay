import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  GrpcStatus,
  createBackendErrorEnvelopeAdapter,
} from './errorEnvelope.js';

class TestAppError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code = 'ERR_INTERNAL',
    public details?: unknown,
    public retryAfter?: number,
    public metadata?: Record<string, unknown>,
  ) {
    super(message);
  }
}

describe('BackendErrorEnvelopeAdapter (#1629)', () => {
  it('unifies middleware AppErrors, domain AppErrors, and Prisma errors across REST and gRPC', () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const metrics = { increment: vi.fn() };
    const tracer = { startSpan: vi.fn(() => ({ setAttribute: vi.fn(), end: vi.fn() })) };
    const adapter = createBackendErrorEnvelopeAdapter({ logger, metrics, tracer });

    const authRest = adapter.toRestEnvelope(new TestAppError(401, 'Expired bearer token', 'ERR_AUTH_UNAUTHENTICATED'), {
      requestId: 'req_auth_1',
      traceId: 'tr_auth_1',
    });
    expect(authRest.error.code).toBe('ERR_AUTH_UNAUTHENTICATED');
    expect(authRest.error.status).toBe(401);
    expect(authRest.error.grpcCode).toBe(GrpcStatus.UNAUTHENTICATED);
    expect(authRest.error.retryable).toBe(false);

    const paymentGrpc = adapter.toGrpcEnvelope(
      new TestAppError(402, 'Balance below minimum', 'PAYMENT_ERROR', undefined, undefined, {
        wallet: 'GABC',
        secretKey: 'S_NEVER_LEAK',
      }),
      { requestId: 'req_pay_2' },
    );
    expect(paymentGrpc.code).toBe(GrpcStatus.FAILED_PRECONDITION);
    expect(paymentGrpc.metadata['x-error-code']).toBe('ERR_PAYMENT_INSUFFICIENT_FUNDS');
    expect(paymentGrpc.metadata['x-http-status']).toBe('402');

    const prismaConflict = adapter.toRestEnvelope({ code: 'P2002', message: 'Unique constraint' });
    expect(prismaConflict.error.code).toBe('ERR_CONFIG_CONFLICT');
    expect(prismaConflict.error.status).toBe(409);
    expect(prismaConflict.error.grpcCode).toBe(GrpcStatus.ALREADY_EXISTS);

    expect(logger.warn).toHaveBeenCalled();
    expect(metrics.increment).toHaveBeenCalled();
    expect(tracer.startSpan).toHaveBeenCalled();
  });

  it('translates upstream gRPC errors and Zod-like validation issues into unified REST responses', () => {
    const adapter = createBackendErrorEnvelopeAdapter();

    const fromUpstreamGrpc = adapter.toRestEnvelope({
      code: GrpcStatus.RESOURCE_EXHAUSTED,
      details: 'Tenant quota exceeded',
      metadata: {
        'x-request-id': 'req_grpc_9',
        'retry-after-ms': '12000',
      },
    });
    expect(fromUpstreamGrpc.error.code).toBe('ERR_RATE_LIMIT_EXCEEDED');
    expect(fromUpstreamGrpc.error.status).toBe(429);
    expect(fromUpstreamGrpc.error.retryAfter).toBe(12);
    expect(fromUpstreamGrpc.error.requestId).toBe('req_grpc_9');

    const zodLike = adapter.toGrpcEnvelope({
      issues: [{ path: ['destination', 'chain'], message: 'Unsupported chain', code: 'invalid_enum' }],
    });
    expect(zodLike.code).toBe(GrpcStatus.INVALID_ARGUMENT);
    expect(zodLike.details.some((d) => d['@type'] === 'type.googleapis.com/google.rpc.BadRequest')).toBe(true);
  });

  it('writes Express REST headers/body, creates GrpcServiceError, and masks unknown errors in production', () => {
    const adapter = createBackendErrorEnvelopeAdapter({ productionMode: true });

    const headers: Record<string, string> = {};
    let sentStatus = 0;
    let sentJson: unknown;
    const res = {
      setHeader: (k: string, v: string) => {
        headers[k] = v;
      },
      status: (code: number) => {
        sentStatus = code;
        return res;
      },
      json: (payload: unknown) => {
        sentJson = payload;
        return res;
      },
    } as unknown as Response;

    const req = {
      headers: {
        'x-request-id': 'req_express_77',
        'x-trace-id': 'tr_express_77',
      },
    } as unknown as Request;

    adapter.sendRestResponse(res, new TestAppError(429, 'Slow down', 'ERR_RATE_LIMIT_EXCEEDED', undefined, 45), req);
    expect(sentStatus).toBe(429);
    expect(headers['Retry-After']).toBe('45');
    expect(headers['X-Request-Id']).toBe('req_express_77');
    expect((sentJson as { error: { retryable: boolean } }).error.retryable).toBe(true);

    const svcErr = adapter.toGrpcServiceError(new TestAppError(502, 'Soroban RPC 502', 'ERR_BLOCKCHAIN_TRANSACTION_FAILED'), {
      requestId: 'req_rpc_5',
    });
    expect(svcErr.code).toBe(GrpcStatus.UNAVAILABLE);
    expect(svcErr.status).toBe('UNAVAILABLE');
    expect(svcErr.metadata['x-error-retryable']).toBe('true');

    const redactedVal = adapter.toRestEnvelope(
      new TestAppError(400, 'Bad credentials payload', 'ERR_VALIDATION_FAILED', { apiToken: 'tok_secret_123', field: 'email' }),
    );
    expect(redactedVal.error.details).toEqual({ apiToken: '[REDACTED]', field: 'email' });

    const maskedProd = adapter.toRestEnvelope(new Error('select * from pg_shadow failed'));
    expect(maskedProd.error.status).toBe(500);
    expect(maskedProd.error.code).toBe('ERR_INTERNAL');
    expect(maskedProd.error.message).toBe('Internal server error');
  });
});
