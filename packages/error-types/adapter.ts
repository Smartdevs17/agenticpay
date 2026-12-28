import {
  grpcCodeToName,
  resolveCanonicalSpec,
  resolveGrpcCode,
  sanitizeDetailsRecord,
} from './mapping';
import type {
  CanonicalErrorDescriptor,
  ErrorEnvelopeInput,
  ErrorEnvelopeLogger,
  ErrorEnvelopeMetrics,
  ErrorEnvelopeMetricsSnapshot,
  ErrorEnvelopeTelemetryEvent,
  ErrorEnvelopeTracer,
  FieldViolation,
  GrpcBadRequestDetail,
  GrpcErrorEnvelope,
  GrpcErrorInfoDetail,
  GrpcRequestInfoDetail,
  GrpcRetryInfoDetail,
  GrpcStatusDetail,
  RestErrorEnvelope,
} from './types';

export interface ErrorEnvelopeAdapterOptions {
  domain?: string;
  logger?: ErrorEnvelopeLogger;
  metrics?: ErrorEnvelopeMetrics;
  tracer?: ErrorEnvelopeTracer;
  onEvent?: (event: ErrorEnvelopeTelemetryEvent) => void;
  clock?: () => number;
}

const DEFAULT_DOMAIN = 'agenticpay.io';
const MAX_RETRY_AFTER_SECONDS = 86_400;

function normalizeRetryAfter(value?: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil(value));
}

function extractFieldViolations(explicit?: FieldViolation[], details?: unknown): FieldViolation[] | undefined {
  const list: FieldViolation[] = [];
  if (Array.isArray(explicit)) {
    for (const v of explicit) {
      if (v && typeof v.field === 'string' && typeof v.description === 'string') {
        list.push({ field: v.field, description: v.description, ...(v.code ? { code: v.code } : {}) });
      }
    }
  }
  if (list.length === 0 && details && typeof details === 'object' && !Array.isArray(details)) {
    const issues = (details as { issues?: unknown }).issues;
    if (Array.isArray(issues)) {
      for (const issue of issues) {
        if (issue && typeof issue === 'object') {
          const rawPath = (issue as { path?: unknown }).path;
          const field = Array.isArray(rawPath) ? rawPath.map(String).join('.') : String(rawPath ?? 'root');
          const description = String((issue as { message?: unknown }).message ?? 'Invalid value');
          const code = typeof (issue as { code?: unknown }).code === 'string' ? (issue as { code: string }).code : undefined;
          list.push({ field, description, ...(code ? { code } : {}) });
        }
      }
    }
  }
  return list.length > 0 ? list : undefined;
}

export function normalizeToCanonicalError(input: ErrorEnvelopeInput): {
  descriptor: CanonicalErrorDescriptor;
  redactedFields: number;
} {
  const resolvedGrpc = resolveGrpcCode(input.grpcCode);
  const { canonicalCode, spec } = resolveCanonicalSpec({
    code: input.code,
    httpStatus: input.httpStatus,
    grpcCode: resolvedGrpc,
  });

  const httpStatus =
    typeof input.httpStatus === 'number' && input.httpStatus >= 400 && input.httpStatus <= 599
      ? input.httpStatus
      : spec.httpStatus;
  const grpcCode = resolvedGrpc ?? spec.grpcCode;
  const grpcStatus = grpcCodeToName(grpcCode);
  const message =
    typeof input.message === 'string' && input.message.trim().length > 0
      ? input.message.trim()
      : spec.defaultMessage;
  const retryAfterSeconds = normalizeRetryAfter(input.retryAfterSeconds);
  const retryable = typeof input.retryable === 'boolean' ? input.retryable : spec.retryable;
  const fieldViolations = extractFieldViolations(input.fieldViolations, input.details);
  const { sanitized, redactedCount } = sanitizeDetailsRecord(input.details);

  const descriptor: CanonicalErrorDescriptor = {
    code: canonicalCode,
    category: spec.category,
    message,
    httpStatus,
    grpcCode,
    grpcStatus,
    retryable,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...(input.requestId ? { requestId: input.requestId } : {}),
    ...(input.traceId ? { traceId: input.traceId } : {}),
    ...(fieldViolations ? { fieldViolations } : {}),
    ...(sanitized ? { details: sanitized } : {}),
  };

  return { descriptor, redactedFields: redactedCount };
}

export function toRestErrorEnvelope(descriptor: CanonicalErrorDescriptor): RestErrorEnvelope {
  return {
    error: {
      code: descriptor.code,
      message: descriptor.message,
      status: descriptor.httpStatus,
      grpcCode: descriptor.grpcCode,
      grpcStatus: descriptor.grpcStatus,
      retryable: descriptor.retryable,
      ...(descriptor.details !== undefined ? { details: descriptor.details } : {}),
      ...(descriptor.fieldViolations !== undefined ? { fieldViolations: descriptor.fieldViolations } : {}),
      ...(descriptor.requestId ? { requestId: descriptor.requestId } : {}),
      ...(descriptor.traceId ? { traceId: descriptor.traceId } : {}),
      ...(descriptor.retryAfterSeconds !== undefined ? { retryAfter: descriptor.retryAfterSeconds } : {}),
    },
  };
}

export function toGrpcErrorEnvelope(
  descriptor: CanonicalErrorDescriptor,
  domain = DEFAULT_DOMAIN,
): GrpcErrorEnvelope {
  const details: GrpcStatusDetail[] = [];
  const errorInfoMeta: Record<string, string> = {
    category: descriptor.category,
    httpStatus: String(descriptor.httpStatus),
    retryable: String(descriptor.retryable),
  };
  if (descriptor.details) {
    for (const [k, v] of Object.entries(descriptor.details)) {
      if (v !== undefined && v !== null) {
        errorInfoMeta[`detail.${k}`] = typeof v === 'string' ? v : JSON.stringify(v);
      }
    }
  }
  const errorInfo: GrpcErrorInfoDetail = {
    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
    reason: descriptor.code,
    domain,
    metadata: errorInfoMeta,
  };
  details.push(errorInfo);

  if (descriptor.retryAfterSeconds !== undefined) {
    const retryInfo: GrpcRetryInfoDetail = {
      '@type': 'type.googleapis.com/google.rpc.RetryInfo',
      retryDelay: `${descriptor.retryAfterSeconds}s`,
    };
    details.push(retryInfo);
  }

  if (descriptor.fieldViolations && descriptor.fieldViolations.length > 0) {
    const badReq: GrpcBadRequestDetail = {
      '@type': 'type.googleapis.com/google.rpc.BadRequest',
      fieldViolations: descriptor.fieldViolations.map((v) => ({
        field: v.field,
        description: v.description,
      })),
    };
    details.push(badReq);
  }

  if (descriptor.requestId) {
    const reqInfo: GrpcRequestInfoDetail = {
      '@type': 'type.googleapis.com/google.rpc.RequestInfo',
      requestId: descriptor.requestId,
      ...(descriptor.traceId ? { servingData: descriptor.traceId } : {}),
    };
    details.push(reqInfo);
  }

  const metadata: Record<string, string> = {
    'x-error-code': descriptor.code,
    'x-http-status': String(descriptor.httpStatus),
    'x-error-retryable': String(descriptor.retryable),
  };
  if (descriptor.requestId) metadata['x-request-id'] = descriptor.requestId;
  if (descriptor.traceId) metadata['x-trace-id'] = descriptor.traceId;
  if (descriptor.retryAfterSeconds !== undefined) {
    metadata['retry-after-ms'] = String(descriptor.retryAfterSeconds * 1000);
  }

  return {
    code: descriptor.grpcCode,
    status: descriptor.grpcStatus,
    message: descriptor.message,
    details,
    metadata,
  };
}

export function fromRestErrorEnvelope(envelope: unknown): CanonicalErrorDescriptor {
  const payload =
    envelope && typeof envelope === 'object' && 'error' in envelope
      ? (envelope as { error?: Record<string, unknown> }).error
      : undefined;
  if (!payload || typeof payload !== 'object') {
    return normalizeToCanonicalError({ code: 'ERR_INTERNAL', message: 'Malformed REST error envelope' }).descriptor;
  }
  return normalizeToCanonicalError({
    code: typeof payload.code === 'string' ? payload.code : undefined,
    message: typeof payload.message === 'string' ? payload.message : undefined,
    httpStatus: typeof payload.status === 'number' ? payload.status : undefined,
    grpcCode:
      typeof payload.grpcCode === 'number'
        ? (payload.grpcCode as CanonicalErrorDescriptor['grpcCode'])
        : typeof payload.grpcStatus === 'string'
          ? (payload.grpcStatus as CanonicalErrorDescriptor['grpcStatus'])
          : undefined,
    retryable: typeof payload.retryable === 'boolean' ? payload.retryable : undefined,
    retryAfterSeconds: typeof payload.retryAfter === 'number' ? payload.retryAfter : undefined,
    requestId: typeof payload.requestId === 'string' ? payload.requestId : undefined,
    traceId: typeof payload.traceId === 'string' ? payload.traceId : undefined,
    fieldViolations: Array.isArray(payload.fieldViolations)
      ? (payload.fieldViolations as FieldViolation[])
      : undefined,
    details: payload.details,
  }).descriptor;
}

function parseRetryDelaySeconds(delay?: string, metadataMs?: string): number | undefined {
  if (typeof delay === 'string') {
    const match = /^(\d+(?:\.\d+)?)s$/.exec(delay.trim());
    if (match) return normalizeRetryAfter(Number(match[1]));
  }
  if (typeof metadataMs === 'string' && /^\d+$/.test(metadataMs)) {
    return normalizeRetryAfter(Number(metadataMs) / 1000);
  }
  return undefined;
}

export function fromGrpcErrorEnvelope(envelope: unknown): CanonicalErrorDescriptor {
  if (!envelope || typeof envelope !== 'object') {
    return normalizeToCanonicalError({ code: 'ERR_INTERNAL', message: 'Malformed gRPC error envelope' }).descriptor;
  }
  const raw = envelope as Partial<GrpcErrorEnvelope> & { details?: unknown };
  const meta = raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {};
  let reason: string | undefined = meta['x-error-code'];
  let httpStatus = meta['x-http-status'] ? Number(meta['x-http-status']) : undefined;
  let retryable =
    meta['x-error-retryable'] === 'true' ? true : meta['x-error-retryable'] === 'false' ? false : undefined;
  let retryDelayStr: string | undefined;
  let requestId: string | undefined = meta['x-request-id'];
  let traceId: string | undefined = meta['x-trace-id'];
  let fieldViolations: FieldViolation[] | undefined;
  const parsedDetails: Record<string, unknown> = {};

  if (Array.isArray(raw.details)) {
    for (const item of raw.details as GrpcStatusDetail[]) {
      if (!item || typeof item !== 'object') continue;
      if (item['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo') {
        reason = reason ?? item.reason;
        if (item.metadata?.httpStatus && !httpStatus) httpStatus = Number(item.metadata.httpStatus);
        if (item.metadata?.retryable && retryable === undefined) retryable = item.metadata.retryable === 'true';
        for (const [k, v] of Object.entries(item.metadata ?? {})) {
          if (k.startsWith('detail.')) {
            const subKey = k.slice('detail.'.length);
            try {
              parsedDetails[subKey] = JSON.parse(v);
            } catch {
              parsedDetails[subKey] = v;
            }
          }
        }
      } else if (item['@type'] === 'type.googleapis.com/google.rpc.RetryInfo') {
        retryDelayStr = item.retryDelay;
      } else if (item['@type'] === 'type.googleapis.com/google.rpc.BadRequest') {
        fieldViolations = item.fieldViolations.map((v) => ({ field: v.field, description: v.description }));
      } else if (item['@type'] === 'type.googleapis.com/google.rpc.RequestInfo') {
        requestId = requestId ?? item.requestId;
        traceId = traceId ?? item.servingData;
      }
    }
  }

  return normalizeToCanonicalError({
    code: reason,
    message: typeof raw.message === 'string' ? raw.message : undefined,
    httpStatus,
    grpcCode: raw.code ?? raw.status,
    retryable,
    retryAfterSeconds: parseRetryDelaySeconds(retryDelayStr, meta['retry-after-ms']),
    requestId,
    traceId,
    fieldViolations,
    details: Object.keys(parsedDetails).length > 0 ? parsedDetails : undefined,
  }).descriptor;
}

export class TypedErrorEnvelopeAdapter {
  private readonly domain: string;
  private readonly logger?: ErrorEnvelopeLogger;
  private readonly metrics?: ErrorEnvelopeMetrics;
  private readonly tracer?: ErrorEnvelopeTracer;
  private readonly onEvent?: (event: ErrorEnvelopeTelemetryEvent) => void;
  private readonly clock: () => number;
  private readonly counters: ErrorEnvelopeMetricsSnapshot = {
    normalizedTotal: 0,
    toRestTotal: 0,
    toGrpcTotal: 0,
    fromRestTotal: 0,
    fromGrpcTotal: 0,
    redactedFieldsTotal: 0,
  };

  constructor(options: ErrorEnvelopeAdapterOptions = {}) {
    this.domain = options.domain ?? DEFAULT_DOMAIN;
    this.logger = options.logger;
    this.metrics = options.metrics;
    this.tracer = options.tracer;
    this.onEvent = options.onEvent;
    this.clock = options.clock ?? (() => Date.now());
  }

  normalize(input: ErrorEnvelopeInput): CanonicalErrorDescriptor {
    const { descriptor, redactedFields } = normalizeToCanonicalError(input);
    this.counters.normalizedTotal += 1;
    if (redactedFields > 0) {
      this.counters.redactedFieldsTotal += redactedFields;
      this.record('error_envelope.redacted', descriptor, redactedFields);
    }
    this.record('error_envelope.normalized', descriptor);
    return descriptor;
  }

  toRest(input: ErrorEnvelopeInput | CanonicalErrorDescriptor): RestErrorEnvelope {
    const descriptor = this.ensureCanonical(input);
    this.counters.toRestTotal += 1;
    this.record('error_envelope.to_rest', descriptor);
    return toRestErrorEnvelope(descriptor);
  }

  toGrpc(input: ErrorEnvelopeInput | CanonicalErrorDescriptor): GrpcErrorEnvelope {
    const descriptor = this.ensureCanonical(input);
    this.counters.toGrpcTotal += 1;
    this.record('error_envelope.to_grpc', descriptor);
    return toGrpcErrorEnvelope(descriptor, this.domain);
  }

  fromRest(envelope: unknown): CanonicalErrorDescriptor {
    const descriptor = fromRestErrorEnvelope(envelope);
    this.counters.fromRestTotal += 1;
    this.record('error_envelope.from_rest', descriptor);
    return descriptor;
  }

  fromGrpc(envelope: unknown): CanonicalErrorDescriptor {
    const descriptor = fromGrpcErrorEnvelope(envelope);
    this.counters.fromGrpcTotal += 1;
    this.record('error_envelope.from_grpc', descriptor);
    return descriptor;
  }

  grpcToRest(envelope: unknown): RestErrorEnvelope {
    return this.toRest(this.fromGrpc(envelope));
  }

  restToGrpc(envelope: unknown): GrpcErrorEnvelope {
    return this.toGrpc(this.fromRest(envelope));
  }

  getMetricsSnapshot(): ErrorEnvelopeMetricsSnapshot {
    return { ...this.counters };
  }

  private ensureCanonical(input: ErrorEnvelopeInput | CanonicalErrorDescriptor): CanonicalErrorDescriptor {
    if (
      'category' in input &&
      'grpcStatus' in input &&
      typeof input.httpStatus === 'number' &&
      typeof input.grpcCode === 'number'
    ) {
      return input;
    }
    return this.normalize(input);
  }

  private record(
    eventName: ErrorEnvelopeTelemetryEvent['event'],
    descriptor: CanonicalErrorDescriptor,
    redactedFields?: number,
  ): void {
    const span = this.tracer?.startSpan?.(eventName, {
      code: descriptor.code,
      httpStatus: descriptor.httpStatus,
      grpcCode: descriptor.grpcCode,
      retryable: descriptor.retryable,
    });
    span?.setAttribute?.('error.category', descriptor.category);
    span?.end?.();

    this.metrics?.increment?.(`${eventName}_total`, {
      code: descriptor.code,
      category: descriptor.category,
      grpcStatus: descriptor.grpcStatus,
    });

    const payload: Record<string, unknown> = {
      code: descriptor.code,
      category: descriptor.category,
      httpStatus: descriptor.httpStatus,
      grpcCode: descriptor.grpcCode,
      grpcStatus: descriptor.grpcStatus,
      retryable: descriptor.retryable,
      ...(descriptor.requestId ? { requestId: descriptor.requestId } : {}),
      ...(descriptor.traceId ? { traceId: descriptor.traceId } : {}),
      ...(redactedFields !== undefined ? { redactedFields } : {}),
    };
    if (descriptor.httpStatus >= 500) {
      this.logger?.error?.(eventName, payload);
    } else {
      this.logger?.warn?.(eventName, payload);
    }

    this.onEvent?.({
      event: eventName,
      code: descriptor.code,
      category: descriptor.category,
      httpStatus: descriptor.httpStatus,
      grpcCode: descriptor.grpcCode,
      grpcStatus: descriptor.grpcStatus,
      retryable: descriptor.retryable,
      ...(descriptor.requestId ? { requestId: descriptor.requestId } : {}),
      ...(descriptor.traceId ? { traceId: descriptor.traceId } : {}),
      ...(redactedFields !== undefined ? { redactedFields } : {}),
      timestampMs: this.clock(),
    });
  }
}

export function createErrorEnvelopeAdapter(options?: ErrorEnvelopeAdapterOptions): TypedErrorEnvelopeAdapter {
  return new TypedErrorEnvelopeAdapter(options);
}
