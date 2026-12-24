import {
  GrpcStatus,
  type ErrorCategory,
  type GrpcStatusCode,
  type GrpcStatusName,
} from './types';

export interface CanonicalCodeSpec {
  code: string;
  category: ErrorCategory;
  httpStatus: number;
  grpcCode: GrpcStatusCode;
  grpcStatus: GrpcStatusName;
  defaultMessage: string;
  retryable: boolean;
}

export const CANONICAL_ERROR_SPECS: Record<string, CanonicalCodeSpec> = {
  ERR_AUTH_UNAUTHENTICATED: {
    code: 'ERR_AUTH_UNAUTHENTICATED',
    category: 'auth',
    httpStatus: 401,
    grpcCode: GrpcStatus.UNAUTHENTICATED,
    grpcStatus: 'UNAUTHENTICATED',
    defaultMessage: 'Authentication required',
    retryable: false,
  },
  ERR_AUTH_FORBIDDEN: {
    code: 'ERR_AUTH_FORBIDDEN',
    category: 'auth',
    httpStatus: 403,
    grpcCode: GrpcStatus.PERMISSION_DENIED,
    grpcStatus: 'PERMISSION_DENIED',
    defaultMessage: 'Not authorized',
    retryable: false,
  },
  ERR_VALIDATION_FAILED: {
    code: 'ERR_VALIDATION_FAILED',
    category: 'validation',
    httpStatus: 400,
    grpcCode: GrpcStatus.INVALID_ARGUMENT,
    grpcStatus: 'INVALID_ARGUMENT',
    defaultMessage: 'Request validation failed',
    retryable: false,
  },
  ERR_RESOURCE_NOT_FOUND: {
    code: 'ERR_RESOURCE_NOT_FOUND',
    category: 'validation',
    httpStatus: 404,
    grpcCode: GrpcStatus.NOT_FOUND,
    grpcStatus: 'NOT_FOUND',
    defaultMessage: 'Resource not found',
    retryable: false,
  },
  ERR_CONFIG_INVALID_VALUE: {
    code: 'ERR_CONFIG_INVALID_VALUE',
    category: 'configuration',
    httpStatus: 400,
    grpcCode: GrpcStatus.INVALID_ARGUMENT,
    grpcStatus: 'INVALID_ARGUMENT',
    defaultMessage: 'Invalid configuration value',
    retryable: false,
  },
  ERR_CONFIG_CONFLICT: {
    code: 'ERR_CONFIG_CONFLICT',
    category: 'configuration',
    httpStatus: 409,
    grpcCode: GrpcStatus.ALREADY_EXISTS,
    grpcStatus: 'ALREADY_EXISTS',
    defaultMessage: 'Configuration update conflict',
    retryable: false,
  },
  ERR_PAYMENT_INSUFFICIENT_FUNDS: {
    code: 'ERR_PAYMENT_INSUFFICIENT_FUNDS',
    category: 'payment',
    httpStatus: 402,
    grpcCode: GrpcStatus.FAILED_PRECONDITION,
    grpcStatus: 'FAILED_PRECONDITION',
    defaultMessage: 'Insufficient funds',
    retryable: false,
  },
  ERR_BLOCKCHAIN_TRANSACTION_FAILED: {
    code: 'ERR_BLOCKCHAIN_TRANSACTION_FAILED',
    category: 'blockchain',
    httpStatus: 502,
    grpcCode: GrpcStatus.UNAVAILABLE,
    grpcStatus: 'UNAVAILABLE',
    defaultMessage: 'Blockchain transaction failed',
    retryable: true,
  },
  ERR_RATE_LIMIT_EXCEEDED: {
    code: 'ERR_RATE_LIMIT_EXCEEDED',
    category: 'rate_limit',
    httpStatus: 429,
    grpcCode: GrpcStatus.RESOURCE_EXHAUSTED,
    grpcStatus: 'RESOURCE_EXHAUSTED',
    defaultMessage: 'Rate limit exceeded',
    retryable: true,
  },
  ERR_DEADLINE_EXCEEDED: {
    code: 'ERR_DEADLINE_EXCEEDED',
    category: 'timeout',
    httpStatus: 504,
    grpcCode: GrpcStatus.DEADLINE_EXCEEDED,
    grpcStatus: 'DEADLINE_EXCEEDED',
    defaultMessage: 'Request deadline exceeded',
    retryable: true,
  },
  ERR_CANCELLED: {
    code: 'ERR_CANCELLED',
    category: 'timeout',
    httpStatus: 499,
    grpcCode: GrpcStatus.CANCELLED,
    grpcStatus: 'CANCELLED',
    defaultMessage: 'Request cancelled by caller',
    retryable: true,
  },
  ERR_UNIMPLEMENTED: {
    code: 'ERR_UNIMPLEMENTED',
    category: 'unimplemented',
    httpStatus: 501,
    grpcCode: GrpcStatus.UNIMPLEMENTED,
    grpcStatus: 'UNIMPLEMENTED',
    defaultMessage: 'Operation not implemented',
    retryable: false,
  },
  ERR_INTERNAL: {
    code: 'ERR_INTERNAL',
    category: 'internal',
    httpStatus: 500,
    grpcCode: GrpcStatus.INTERNAL,
    grpcStatus: 'INTERNAL',
    defaultMessage: 'Internal server error',
    retryable: false,
  },
};

const LEGACY_ALIASES: Record<string, string> = {
  AUTHENTICATION_ERROR: 'ERR_AUTH_UNAUTHENTICATED',
  AUTH_ERROR: 'ERR_AUTH_UNAUTHENTICATED',
  UNAUTHORIZED: 'ERR_AUTH_UNAUTHENTICATED',
  AUTHORIZATION_ERROR: 'ERR_AUTH_FORBIDDEN',
  FORBIDDEN: 'ERR_AUTH_FORBIDDEN',
  VALIDATION_ERROR: 'ERR_VALIDATION_FAILED',
  VALIDATION_FAILED: 'ERR_VALIDATION_FAILED',
  NOT_FOUND: 'ERR_RESOURCE_NOT_FOUND',
  CONFLICT: 'ERR_CONFIG_CONFLICT',
  PAYMENT_ERROR: 'ERR_PAYMENT_INSUFFICIENT_FUNDS',
  INSUFFICIENT_FUNDS: 'ERR_PAYMENT_INSUFFICIENT_FUNDS',
  RATE_LIMIT_EXCEEDED: 'ERR_RATE_LIMIT_EXCEEDED',
  EDGE_ERROR: 'ERR_BLOCKCHAIN_TRANSACTION_FAILED',
  TIMEOUT: 'ERR_DEADLINE_EXCEEDED',
  DEADLINE_EXCEEDED: 'ERR_DEADLINE_EXCEEDED',
  CANCELLED: 'ERR_CANCELLED',
  UNIMPLEMENTED: 'ERR_UNIMPLEMENTED',
  UNSUPPORTED_API_VERSION: 'ERR_RESOURCE_NOT_FOUND',
  INTERNAL_SERVER_ERROR: 'ERR_INTERNAL',
  INTERNAL_ERROR: 'ERR_INTERNAL',
};

const GRPC_CODE_TO_NAME: Record<GrpcStatusCode, GrpcStatusName> = {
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

export function grpcCodeToName(code: number): GrpcStatusName {
  if (Object.prototype.hasOwnProperty.call(GRPC_CODE_TO_NAME, code)) {
    return GRPC_CODE_TO_NAME[code as GrpcStatusCode];
  }
  return 'INTERNAL';
}

export function resolveGrpcCode(input?: GrpcStatusCode | GrpcStatusName): GrpcStatusCode | undefined {
  if (typeof input === 'number' && Object.prototype.hasOwnProperty.call(GRPC_CODE_TO_NAME, input)) {
    return input;
  }
  if (typeof input === 'string' && Object.prototype.hasOwnProperty.call(GrpcStatus, input)) {
    return GrpcStatus[input];
  }
  return undefined;
}

export function codeFromHttpStatus(httpStatus: number): string {
  switch (httpStatus) {
    case 400:
    case 422:
      return 'ERR_VALIDATION_FAILED';
    case 401:
      return 'ERR_AUTH_UNAUTHENTICATED';
    case 402:
      return 'ERR_PAYMENT_INSUFFICIENT_FUNDS';
    case 403:
      return 'ERR_AUTH_FORBIDDEN';
    case 404:
      return 'ERR_RESOURCE_NOT_FOUND';
    case 408:
    case 504:
      return 'ERR_DEADLINE_EXCEEDED';
    case 409:
      return 'ERR_CONFIG_CONFLICT';
    case 429:
      return 'ERR_RATE_LIMIT_EXCEEDED';
    case 499:
      return 'ERR_CANCELLED';
    case 501:
      return 'ERR_UNIMPLEMENTED';
    case 502:
    case 503:
      return 'ERR_BLOCKCHAIN_TRANSACTION_FAILED';
    default:
      return 'ERR_INTERNAL';
  }
}

export function codeFromGrpcStatus(grpcCode: GrpcStatusCode): string {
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

export function resolveCanonicalSpec(options: {
  code?: string;
  httpStatus?: number;
  grpcCode?: GrpcStatusCode;
}): { canonicalCode: string; spec: CanonicalCodeSpec } {
  const trimmed = options.code?.trim();
  if (trimmed) {
    if (CANONICAL_ERROR_SPECS[trimmed]) {
      return { canonicalCode: trimmed, spec: CANONICAL_ERROR_SPECS[trimmed] };
    }
    const aliased = LEGACY_ALIASES[trimmed];
    if (aliased && CANONICAL_ERROR_SPECS[aliased]) {
      return { canonicalCode: aliased, spec: CANONICAL_ERROR_SPECS[aliased] };
    }
    if (trimmed.startsWith('ERR_')) {
      const fallbackKey =
        options.grpcCode !== undefined
          ? codeFromGrpcStatus(options.grpcCode)
          : options.httpStatus !== undefined
            ? codeFromHttpStatus(options.httpStatus)
            : 'ERR_INTERNAL';
      const base = CANONICAL_ERROR_SPECS[fallbackKey] ?? CANONICAL_ERROR_SPECS.ERR_INTERNAL;
      return {
        canonicalCode: trimmed,
        spec: {
          ...base,
          code: trimmed,
          httpStatus: options.httpStatus ?? base.httpStatus,
          grpcCode: options.grpcCode ?? base.grpcCode,
          grpcStatus: grpcCodeToName(options.grpcCode ?? base.grpcCode),
        },
      };
    }
  }

  const inferredKey =
    options.grpcCode !== undefined
      ? codeFromGrpcStatus(options.grpcCode)
      : options.httpStatus !== undefined
        ? codeFromHttpStatus(options.httpStatus)
        : 'ERR_INTERNAL';
  const spec = CANONICAL_ERROR_SPECS[inferredKey] ?? CANONICAL_ERROR_SPECS.ERR_INTERNAL;
  return { canonicalCode: spec.code, spec };
}

const SENSITIVE_KEY_PATTERN = /(password|passwd|secret|token|api[-_]?key|authorization|private[-_]?key|cookie)/i;

export function sanitizeDetailsRecord(
  input: unknown,
  depth = 0,
): { sanitized?: Record<string, unknown>; redactedCount: number } {
  if (!input || typeof input !== 'object' || Array.isArray(input) || depth > 4) {
    return { sanitized: undefined, redactedCount: 0 };
  }
  let redactedCount = 0;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = '[REDACTED]';
      redactedCount += 1;
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const nested = sanitizeDetailsRecord(value, depth + 1);
      out[key] = nested.sanitized ?? {};
      redactedCount += nested.redactedCount;
    } else {
      out[key] = value;
    }
  }
  return { sanitized: Object.keys(out).length > 0 ? out : undefined, redactedCount };
}
