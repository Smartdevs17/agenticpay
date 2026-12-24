/**
 * Canonical transport-agnostic error types for unifying REST and gRPC
 * error envelopes (#1629).
 */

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

export interface FieldViolation {
  field: string;
  description: string;
  code?: string;
}

export interface CanonicalErrorDescriptor {
  code: string;
  category: ErrorCategory;
  message: string;
  httpStatus: number;
  grpcCode: GrpcStatusCode;
  grpcStatus: GrpcStatusName;
  retryable: boolean;
  retryAfterSeconds?: number;
  requestId?: string;
  traceId?: string;
  fieldViolations?: FieldViolation[];
  details?: Record<string, unknown>;
}

export interface RestErrorPayload {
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
}

export interface RestErrorEnvelope {
  error: RestErrorPayload;
}

export interface GrpcErrorInfoDetail {
  '@type': 'type.googleapis.com/google.rpc.ErrorInfo';
  reason: string;
  domain: string;
  metadata: Record<string, string>;
}

export interface GrpcRetryInfoDetail {
  '@type': 'type.googleapis.com/google.rpc.RetryInfo';
  retryDelay: string;
}

export interface GrpcBadRequestDetail {
  '@type': 'type.googleapis.com/google.rpc.BadRequest';
  fieldViolations: Array<{ field: string; description: string }>;
}

export interface GrpcRequestInfoDetail {
  '@type': 'type.googleapis.com/google.rpc.RequestInfo';
  requestId: string;
  servingData?: string;
}

export type GrpcStatusDetail =
  | GrpcErrorInfoDetail
  | GrpcRetryInfoDetail
  | GrpcBadRequestDetail
  | GrpcRequestInfoDetail;

export interface GrpcErrorEnvelope {
  code: GrpcStatusCode;
  status: GrpcStatusName;
  message: string;
  details: GrpcStatusDetail[];
  metadata: Record<string, string>;
}

export interface ErrorEnvelopeInput {
  code?: string;
  message?: string;
  httpStatus?: number;
  grpcCode?: GrpcStatusCode | GrpcStatusName;
  retryable?: boolean;
  retryAfterSeconds?: number;
  requestId?: string;
  traceId?: string;
  fieldViolations?: FieldViolation[];
  details?: unknown;
}

export interface ErrorEnvelopeTelemetryEvent {
  event:
    | 'error_envelope.normalized'
    | 'error_envelope.to_rest'
    | 'error_envelope.to_grpc'
    | 'error_envelope.from_rest'
    | 'error_envelope.from_grpc'
    | 'error_envelope.redacted';
  code: string;
  category: ErrorCategory;
  httpStatus: number;
  grpcCode: GrpcStatusCode;
  grpcStatus: GrpcStatusName;
  retryable: boolean;
  requestId?: string;
  traceId?: string;
  redactedFields?: number;
  timestampMs: number;
}

export interface ErrorEnvelopeLogger {
  warn?: (event: string, fields: Record<string, unknown>) => void;
  error?: (event: string, fields: Record<string, unknown>) => void;
}

export interface ErrorEnvelopeMetrics {
  increment?: (metric: string, tags?: Record<string, string>) => void;
}

export interface ErrorEnvelopeSpan {
  setAttribute?: (key: string, value: string | number | boolean) => void;
  end?: () => void;
}

export interface ErrorEnvelopeTracer {
  startSpan?: (name: string, attrs?: Record<string, string | number | boolean>) => ErrorEnvelopeSpan;
}

export interface ErrorEnvelopeMetricsSnapshot {
  normalizedTotal: number;
  toRestTotal: number;
  toGrpcTotal: number;
  fromRestTotal: number;
  fromGrpcTotal: number;
  redactedFieldsTotal: number;
}
