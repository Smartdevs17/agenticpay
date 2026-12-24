/**
 * Unified REST and gRPC error envelope adapter for backend services (#1629).
 *
 * Bridges Express/REST AppErrors, domain AppErrors, Prisma database errors,
 * schema validation issues, and gRPC status codes behind a single typed
 * canonical error adapter with structured observability and secret redaction.
 */

import type { Request, Response } from 'express';

const DEFAULT_REQUEST_ID_HEADER = 'x-request-id';

const LEGACY_CODE_ALIASES: Record<string, string> = {
  AUTHENTICATION_ERROR: 'ERR_AUTH_UNAUTHENTICATED',
  AUTH_ERROR: 'ERR_AUTH_UNAUTHENTICATED',
  UNAUTHORIZED: 'ERR_AUTH_UNAUTHENTICATED',
  AUTHORIZATION_ERROR: 'ERR_AUTH_FORBIDDEN',
  FORBIDDEN: 'ERR_AUTH_FORBIDDEN',
  VALIDATION_ERROR: 'ERR_VALIDATION_FAILED',
  VALIDATION_FAILED: 'ERR_VALIDATION_FAILED',
  RATE_LIMIT_EXCEEDED: 'ERR_RATE_LIMIT_EXCEEDED',
  NOT_FOUND: 'ERR_RESOURCE_NOT_FOUND',
  PAYMENT_ERROR: 'ERR_PAYMENT_INSUFFICIENT_FUNDS',
  INTERNAL_SERVER_ERROR: 'ERR_INTERNAL',
  INTERNAL_ERROR: 'ERR_INTERNAL',
};

export const GrpcStatus = {
  OK: 0,
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  DATA_LOSS: 15,
  UNAUTHENTICATED: 16,
} as const;

export type GrpcStatusName = keyof typeof GrpcStatus;
export type GrpcStatusCode = (typeof GrpcStatus)[GrpcStatusName];

export type ErrorCategory =
  | 'auth'
  | 'validation'
  | 'payment'
  | 'blockchain'
  | 'rate_limit'
  | 'configuration'
  | 'timeout'
  | 'unimplemented'
  | 'internal';

export interface FieldViolation {
  field: string;
  description: string;
  code?: string;
}

export interface CanonicalBackendError {
  code: string;
  category: ErrorCategory;
  message: string;
  httpStatus: number;
  grpcCode: GrpcStatusCode;
  grpcStatus: GrpcStatusName;
  retryable: boolean;
  isOperational: boolean;
  retryAfterSeconds?: number;
  requestId?: string;
  traceId?: string;
  fieldViolations?: FieldViolation[];
  details?: Record<string, unknown>;
}

export interface RestErrorEnvelope {
  error: {
    code: string;
    message: string;
    status: number;
    grpcCode: GrpcStatusCode;
    grpcStatus: GrpcStatusName;
    retryable: boolean;
    details?: Record<string, unknown>;
    fieldViolations?: FieldViolation[];
    requestId?: string;
    traceId?: string;
    retryAfter?: number;
  };
}

export type GrpcStatusDetail =
  | {
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo';
      reason: string;
      domain: string;
      metadata: Record<string, string>;
    }
  | {
      '@type': 'type.googleapis.com/google.rpc.RetryInfo';
      retryDelay: string;
    }
  | {
      '@type': 'type.googleapis.com/google.rpc.BadRequest';
      fieldViolations: Array<{ field: string; description: string }>;
    }
  | {
      '@type': 'type.googleapis.com/google.rpc.RequestInfo';
      requestId: string;
      servingData?: string;
    };

export interface GrpcErrorEnvelope {
  code: GrpcStatusCode;
  status: GrpcStatusName;
  message: string;
  details: GrpcStatusDetail[];
  metadata: Record<string, string>;
}

export interface GrpcServiceError extends Error {
  code: GrpcStatusCode;
  status: GrpcStatusName;
  details: string;
  grpcDetails: GrpcStatusDetail[];
  metadata: Record<string, string>;
}

export interface ErrorEnvelopeContext {
  requestId?: string;
  traceId?: string;
  productionMode?: boolean;
}

export interface ErrorAdapterObservability {
  domain?: string;
  productionMode?: boolean;
  logger?: {
    warn?: (event: string, fields: Record<string, unknown>) => void;
    error?: (event: string, fields: Record<string, unknown>) => void;
  };
  metrics?: {
    increment?: (metric: string, tags?: Record<string, string>) => void;
  };
  tracer?: {
    startSpan?: (
      name: string,
      attrs?: Record<string, string | number | boolean>,
    ) => { setAttribute?: (k: string, v: string | number | boolean) => void; end?: () => void };
  };
}

const GRPC_NAMES: Record<GrpcStatusCode, GrpcStatusName> = {
  0: 'OK',
  1: 'CANCELLED',
  2: 'UNKNOWN',
  3: 'INVALID_ARGUMENT',
  4: 'DEADLINE_EXCEEDED',
  5: 'NOT_FOUND',
  6: 'ALREADY_EXISTS',
  7: 'PERMISSION_DENIED',
  8: 'RESOURCE_EXHAUSTED',
  9: 'FAILED_PRECONDITION',
  10: 'ABORTED',
  11: 'OUT_OF_RANGE',
  12: 'UNIMPLEMENTED',
  13: 'INTERNAL',
  14: 'UNAVAILABLE',
  15: 'DATA_LOSS',
  16: 'UNAUTHENTICATED',
};

interface CodeMappingRule {
  category: ErrorCategory;
  httpStatus: number;
  grpcCode: GrpcStatusCode;
  retryable: boolean;
}

const CODE_RULES: Record<string, CodeMappingRule> = {
  ERR_AUTH_UNAUTHENTICATED: { category: 'auth', httpStatus: 401, grpcCode: GrpcStatus.UNAUTHENTICATED, retryable: false },
  ERR_AUTH_FORBIDDEN: { category: 'auth', httpStatus: 403, grpcCode: GrpcStatus.PERMISSION_DENIED, retryable: false },
  ERR_VALIDATION_FAILED: { category: 'validation', httpStatus: 400, grpcCode: GrpcStatus.INVALID_ARGUMENT, retryable: false },
  ERR_RESOURCE_NOT_FOUND: { category: 'validation', httpStatus: 404, grpcCode: GrpcStatus.NOT_FOUND, retryable: false },
  ERR_CONFIG_INVALID_VALUE: { category: 'configuration', httpStatus: 400, grpcCode: GrpcStatus.INVALID_ARGUMENT, retryable: false },
  ERR_CONFIG_CONFLICT: { category: 'configuration', httpStatus: 409, grpcCode: GrpcStatus.ALREADY_EXISTS, retryable: false },
  ERR_PAYMENT_INSUFFICIENT_FUNDS: { category: 'payment', httpStatus: 402, grpcCode: GrpcStatus.FAILED_PRECONDITION, retryable: false },
  ERR_BLOCKCHAIN_TRANSACTION_FAILED: { category: 'blockchain', httpStatus: 502, grpcCode: GrpcStatus.UNAVAILABLE, retryable: true },
  ERR_RATE_LIMIT_EXCEEDED: { category: 'rate_limit', httpStatus: 429, grpcCode: GrpcStatus.RESOURCE_EXHAUSTED, retryable: true },
  ERR_DEADLINE_EXCEEDED: { category: 'timeout', httpStatus: 504, grpcCode: GrpcStatus.DEADLINE_EXCEEDED, retryable: true },
  ERR_CANCELLED: { category: 'timeout', httpStatus: 499, grpcCode: GrpcStatus.CANCELLED, retryable: true },
  ERR_UNIMPLEMENTED: { category: 'unimplemented', httpStatus: 501, grpcCode: GrpcStatus.UNIMPLEMENTED, retryable: false },
  ERR_INTERNAL: { category: 'internal', httpStatus: 500, grpcCode: GrpcStatus.INTERNAL, retryable: false },
};

const SENSITIVE_PATTERN = /(password|passwd|secret|token|api[-_]?key|authorization|private[-_]?key|cookie)/i;

function sanitizeDetails(input: unknown, depth = 0): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input) || depth > 4) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (SENSITIVE_PATTERN.test(k)) out[k] = '[REDACTED]';
    else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = sanitizeDetails(v, depth + 1) ?? {};
    else out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeBackendCode(code?: string, status = 500): string {
  if (code && code.startsWith('ERR_')) return code;
  if (code && LEGACY_CODE_ALIASES[code]) return LEGACY_CODE_ALIASES[code];
  if (status === 400 || status === 422) return 'ERR_VALIDATION_FAILED';
  if (status === 401) return 'ERR_AUTH_UNAUTHENTICATED';
  if (status === 402) return 'ERR_PAYMENT_INSUFFICIENT_FUNDS';
  if (status === 403) return 'ERR_AUTH_FORBIDDEN';
  if (status === 404) return 'ERR_RESOURCE_NOT_FOUND';
  if (status === 409) return 'ERR_CONFIG_CONFLICT';
  if (status === 429) return 'ERR_RATE_LIMIT_EXCEEDED';
  if (status === 501) return 'ERR_UNIMPLEMENTED';
  if (status === 502 || status === 503) return 'ERR_BLOCKCHAIN_TRANSACTION_FAILED';
  if (status === 504 || status === 408) return 'ERR_DEADLINE_EXCEEDED';
  return 'ERR_INTERNAL';
}

function translatePrismaLike(err: unknown): { statusCode: number; code: string; message: string } | null {
  if (!err || typeof err !== 'object' || 'statusCode' in err) return null;
  const p = err as { code?: unknown; name?: unknown };
  if (p.code === 'P2002') return { statusCode: 409, code: 'ERR_CONFIG_CONFLICT', message: 'Unique constraint violation: resource already exists' };
  if (p.code === 'P2025') return { statusCode: 404, code: 'ERR_RESOURCE_NOT_FOUND', message: 'Record not found' };
  if (p.code === 'P2003') return { statusCode: 400, code: 'ERR_VALIDATION_FAILED', message: 'Foreign key constraint violation: referenced record does not exist' };
  if (p.name === 'PrismaClientValidationError') return { statusCode: 400, code: 'ERR_VALIDATION_FAILED', message: 'Invalid data provided to database operation' };
  return null;
}

function codeFromGrpc(grpcCode: GrpcStatusCode): string {
  switch (grpcCode) {
    case GrpcStatus.CANCELLED:
      return 'ERR_CANCELLED';
    case GrpcStatus.INVALID_ARGUMENT:
    case GrpcStatus.OUT_OF_RANGE:
      return 'ERR_VALIDATION_FAILED';
    case GrpcStatus.DEADLINE_EXCEEDED:
      return 'ERR_DEADLINE_EXCEEDED';
    case GrpcStatus.NOT_FOUND:
      return 'ERR_RESOURCE_NOT_FOUND';
    case GrpcStatus.ALREADY_EXISTS:
    case GrpcStatus.ABORTED:
      return 'ERR_CONFIG_CONFLICT';
    case GrpcStatus.PERMISSION_DENIED:
      return 'ERR_AUTH_FORBIDDEN';
    case GrpcStatus.RESOURCE_EXHAUSTED:
      return 'ERR_RATE_LIMIT_EXCEEDED';
    case GrpcStatus.FAILED_PRECONDITION:
      return 'ERR_PAYMENT_INSUFFICIENT_FUNDS';
    case GrpcStatus.UNIMPLEMENTED:
      return 'ERR_UNIMPLEMENTED';
    case GrpcStatus.UNAVAILABLE:
      return 'ERR_BLOCKCHAIN_TRANSACTION_FAILED';
    case GrpcStatus.UNAUTHENTICATED:
      return 'ERR_AUTH_UNAUTHENTICATED';
    default:
      return 'ERR_INTERNAL';
  }
}

function extractViolations(source: unknown): FieldViolation[] | undefined {
  if (!source || typeof source !== 'object') return undefined;
  const issues = (source as { issues?: unknown }).issues;
  if (!Array.isArray(issues)) return undefined;
  const violations: FieldViolation[] = [];
  for (const issue of issues) {
    if (issue && typeof issue === 'object') {
      const path = (issue as { path?: unknown }).path;
      const field = Array.isArray(path) ? path.map(String).join('.') : String(path ?? 'root');
      const description = String((issue as { message?: unknown }).message ?? 'Invalid field');
      const code = typeof (issue as { code?: unknown }).code === 'string' ? (issue as { code: string }).code : undefined;
      violations.push({ field, description, ...(code ? { code } : {}) });
    }
  }
  return violations.length > 0 ? violations : undefined;
}

export function extractRequestContext(req?: Request): ErrorEnvelopeContext {
  if (!req) return {};
  const headerReqId =
    (req.headers?.[DEFAULT_REQUEST_ID_HEADER] as string | undefined) ||
    (req.headers?.['x-correlation-id'] as string | undefined);
  const headerTraceId = req.headers?.['x-trace-id'] as string | undefined;
  const bag = req as unknown as Record<string, unknown>;
  const reqId = headerReqId || (typeof bag.id === 'string' ? bag.id : undefined) || (typeof bag.correlationId === 'string' ? bag.correlationId : undefined);
  return {
    ...(reqId ? { requestId: reqId } : {}),
    ...(headerTraceId ? { traceId: headerTraceId } : {}),
  };
}

export class BackendErrorEnvelopeAdapter {
  private readonly domain: string;
  private readonly defaultProductionMode: boolean;
  private readonly obs: ErrorAdapterObservability;

  constructor(obs: ErrorAdapterObservability = {}) {
    this.domain = obs.domain ?? 'agenticpay.io';
    this.defaultProductionMode = obs.productionMode ?? process.env.NODE_ENV === 'production';
    this.obs = obs;
  }

  normalizeError(err: unknown, context: ErrorEnvelopeContext = {}): CanonicalBackendError {
    const prismaMapped = translatePrismaLike(err);
    const target = prismaMapped ?? err;
    const isProduction = context.productionMode ?? this.defaultProductionMode;

    if (
      target &&
      typeof target === 'object' &&
      typeof (target as { statusCode?: unknown }).statusCode === 'number'
    ) {
      const appLike = target as {
        statusCode: number;
        code?: string;
        message?: string;
        details?: unknown;
        metadata?: Record<string, unknown>;
        retryAfter?: number;
      };
      const rawDetails = appLike.details ?? appLike.metadata;
      const normalizedCode = normalizeBackendCode(appLike.code, appLike.statusCode);
      const rule = CODE_RULES[normalizedCode] ?? CODE_RULES.ERR_INTERNAL;
      const httpStatus = appLike.statusCode >= 400 && appLike.statusCode <= 599 ? appLike.statusCode : rule.httpStatus;
      const retryAfter =
        typeof appLike.retryAfter === 'number' && appLike.retryAfter > 0
          ? Math.min(86_400, Math.ceil(appLike.retryAfter))
          : undefined;
      return this.emit('error_envelope.normalized', {
        code: normalizedCode,
        category: rule.category,
        message: appLike.message || 'Request failed',
        httpStatus,
        grpcCode: rule.grpcCode,
        grpcStatus: GRPC_NAMES[rule.grpcCode],
        retryable: rule.retryable,
        isOperational: true,
        ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
        ...(context.requestId ? { requestId: context.requestId } : {}),
        ...(context.traceId ? { traceId: context.traceId } : {}),
        ...(extractViolations(rawDetails) ? { fieldViolations: extractViolations(rawDetails) } : {}),
        ...(sanitizeDetails(rawDetails) ? { details: sanitizeDetails(rawDetails) } : {}),
      });
    }

    const schemaViolations = extractViolations(target);
    if (schemaViolations) {
      const rule = CODE_RULES.ERR_VALIDATION_FAILED;
      return this.emit('error_envelope.normalized', {
        code: 'ERR_VALIDATION_FAILED',
        category: rule.category,
        message: 'Request validation failed',
        httpStatus: rule.httpStatus,
        grpcCode: rule.grpcCode,
        grpcStatus: GRPC_NAMES[rule.grpcCode],
        retryable: false,
        isOperational: true,
        fieldViolations: schemaViolations,
        ...(context.requestId ? { requestId: context.requestId } : {}),
        ...(context.traceId ? { traceId: context.traceId } : {}),
      });
    }

    if (
      target &&
      typeof target === 'object' &&
      typeof (target as { code?: unknown }).code === 'number' &&
      Object.prototype.hasOwnProperty.call(GRPC_NAMES, (target as { code: number }).code)
    ) {
      const rawGrpc = target as {
        code: GrpcStatusCode;
        details?: unknown;
        message?: unknown;
        metadata?: Record<string, string>;
      };
      const meta = rawGrpc.metadata ?? {};
      const mappedCode = meta['x-error-code'] ? normalizeBackendCode(meta['x-error-code']) : codeFromGrpc(rawGrpc.code);
      const rule = CODE_RULES[mappedCode] ?? CODE_RULES.ERR_INTERNAL;
      const msg =
        typeof rawGrpc.details === 'string' && rawGrpc.details.trim().length > 0
          ? rawGrpc.details
          : typeof rawGrpc.message === 'string' && rawGrpc.message.trim().length > 0
            ? rawGrpc.message
            : 'Upstream gRPC request failed';
      const retryMs = meta['retry-after-ms'] ? Number(meta['retry-after-ms']) : NaN;
      const retrySec = Number.isFinite(retryMs) && retryMs > 0 ? Math.min(86_400, Math.ceil(retryMs / 1000)) : undefined;
      return this.emit('error_envelope.normalized', {
        code: mappedCode,
        category: rule.category,
        message: msg,
        httpStatus: rule.httpStatus,
        grpcCode: rawGrpc.code,
        grpcStatus: GRPC_NAMES[rawGrpc.code],
        retryable: rule.retryable,
        isOperational: rawGrpc.code !== GrpcStatus.INTERNAL && rawGrpc.code !== GrpcStatus.UNKNOWN,
        ...(retrySec !== undefined ? { retryAfterSeconds: retrySec } : {}),
        ...(context.requestId ?? meta['x-request-id'] ? { requestId: context.requestId ?? meta['x-request-id'] } : {}),
        ...(context.traceId ?? meta['x-trace-id'] ? { traceId: context.traceId ?? meta['x-trace-id'] } : {}),
      });
    }

    const fallbackMsg =
      isProduction
        ? 'Internal server error'
        : target instanceof Error && target.message
          ? target.message
          : 'Unexpected error';
    return this.emit('error_envelope.normalized', {
      code: 'ERR_INTERNAL',
      category: 'internal',
      message: fallbackMsg,
      httpStatus: 500,
      grpcCode: GrpcStatus.INTERNAL,
      grpcStatus: 'INTERNAL',
      retryable: false,
      isOperational: false,
      ...(context.requestId ? { requestId: context.requestId } : {}),
      ...(context.traceId ? { traceId: context.traceId } : {}),
    });
  }

  toRestEnvelope(err: unknown, context: ErrorEnvelopeContext = {}): RestErrorEnvelope {
    const d = this.isCanonical(err) ? err : this.normalizeError(err, context);
    this.emit('error_envelope.to_rest', d);
    return {
      error: {
        code: d.code,
        message: d.message,
        status: d.httpStatus,
        grpcCode: d.grpcCode,
        grpcStatus: d.grpcStatus,
        retryable: d.retryable,
        ...(d.details ? { details: d.details } : {}),
        ...(d.fieldViolations ? { fieldViolations: d.fieldViolations } : {}),
        ...(d.requestId ? { requestId: d.requestId } : {}),
        ...(d.traceId ? { traceId: d.traceId } : {}),
        ...(d.retryAfterSeconds !== undefined ? { retryAfter: d.retryAfterSeconds } : {}),
      },
    };
  }

  toGrpcEnvelope(err: unknown, context: ErrorEnvelopeContext = {}): GrpcErrorEnvelope {
    const d = this.isCanonical(err) ? err : this.normalizeError(err, context);
    this.emit('error_envelope.to_grpc', d);
    const details: GrpcStatusDetail[] = [
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: d.code,
        domain: this.domain,
        metadata: {
          category: d.category,
          httpStatus: String(d.httpStatus),
          retryable: String(d.retryable),
        },
      },
    ];
    if (d.retryAfterSeconds !== undefined) {
      details.push({
        '@type': 'type.googleapis.com/google.rpc.RetryInfo',
        retryDelay: `${d.retryAfterSeconds}s`,
      });
    }
    if (d.fieldViolations && d.fieldViolations.length > 0) {
      details.push({
        '@type': 'type.googleapis.com/google.rpc.BadRequest',
        fieldViolations: d.fieldViolations.map((v) => ({ field: v.field, description: v.description })),
      });
    }
    if (d.requestId) {
      details.push({
        '@type': 'type.googleapis.com/google.rpc.RequestInfo',
        requestId: d.requestId,
        ...(d.traceId ? { servingData: d.traceId } : {}),
      });
    }

    const metadata: Record<string, string> = {
      'x-error-code': d.code,
      'x-http-status': String(d.httpStatus),
      'x-error-retryable': String(d.retryable),
    };
    if (d.requestId) metadata['x-request-id'] = d.requestId;
    if (d.traceId) metadata['x-trace-id'] = d.traceId;
    if (d.retryAfterSeconds !== undefined) metadata['retry-after-ms'] = String(d.retryAfterSeconds * 1000);

    return { code: d.grpcCode, status: d.grpcStatus, message: d.message, details, metadata };
  }

  toGrpcServiceError(err: unknown, context: ErrorEnvelopeContext = {}): GrpcServiceError {
    const env = this.toGrpcEnvelope(err, context);
    const svcErr = new Error(env.message) as GrpcServiceError;
    svcErr.name = 'GrpcServiceError';
    svcErr.code = env.code;
    svcErr.status = env.status;
    svcErr.details = env.message;
    svcErr.grpcDetails = env.details;
    svcErr.metadata = env.metadata;
    return svcErr;
  }

  sendRestResponse(res: Response, err: unknown, reqOrContext?: Request | ErrorEnvelopeContext): RestErrorEnvelope {
    const ctx =
      reqOrContext && 'headers' in reqOrContext
        ? extractRequestContext(reqOrContext as Request)
        : (reqOrContext as ErrorEnvelopeContext | undefined) ?? {};
    const envelope = this.toRestEnvelope(err, ctx);
    if (envelope.error.retryAfter !== undefined && typeof res.setHeader === 'function') {
      res.setHeader('Retry-After', String(envelope.error.retryAfter));
    }
    if (envelope.error.requestId && typeof res.setHeader === 'function') {
      res.setHeader('X-Request-Id', envelope.error.requestId);
    }
    res.status(envelope.error.status).json(envelope);
    return envelope;
  }

  private isCanonical(val: unknown): val is CanonicalBackendError {
    return Boolean(
      val &&
        typeof val === 'object' &&
        'grpcCode' in val &&
        'grpcStatus' in val &&
        'httpStatus' in val &&
        'category' in val,
    );
  }

  private emit(event: string, descriptor: CanonicalBackendError): CanonicalBackendError {
    const span = this.obs.tracer?.startSpan?.(event, {
      code: descriptor.code,
      httpStatus: descriptor.httpStatus,
      grpcCode: descriptor.grpcCode,
      retryable: descriptor.retryable,
    });
    span?.setAttribute?.('error.category', descriptor.category);
    span?.end?.();

    this.obs.metrics?.increment?.(`${event}_total`, {
      code: descriptor.code,
      category: descriptor.category,
      grpcStatus: descriptor.grpcStatus,
    });

    const logFields: Record<string, unknown> = {
      code: descriptor.code,
      category: descriptor.category,
      httpStatus: descriptor.httpStatus,
      grpcCode: descriptor.grpcCode,
      grpcStatus: descriptor.grpcStatus,
      retryable: descriptor.retryable,
      ...(descriptor.requestId ? { requestId: descriptor.requestId } : {}),
      ...(descriptor.traceId ? { traceId: descriptor.traceId } : {}),
    };
    if (descriptor.httpStatus >= 500) {
      this.obs.logger?.error?.(event, logFields);
    } else {
      this.obs.logger?.warn?.(event, logFields);
    }
    return descriptor;
  }
}

export function createBackendErrorEnvelopeAdapter(
  obs?: ErrorAdapterObservability,
): BackendErrorEnvelopeAdapter {
  return new BackendErrorEnvelopeAdapter(obs);
}
