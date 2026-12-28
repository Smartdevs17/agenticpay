/**
 * Edge worker HTTP handler for tax jurisdiction mapping with signed audit trail (Issue #1704).
 *
 * Exposes:
 *   POST /api/v1/tax/jurisdiction/map           - Resolve tax jurisdiction & append signed audit entry
 *   GET  /api/v1/tax/jurisdiction/audit         - Export paginated signed audit trail + head hash
 *   POST /api/v1/tax/jurisdiction/audit/verify  - Independently verify chain & HMAC-SHA256 signatures
 */

import { createEdgeErrorResponse } from '../errors';
import { readRequestBodyWithinLimit } from '../requestBody';
import {
  TaxJurisdictionMappingJob,
  type SignedTaxAuditEntry,
  type TaxJurisdictionMappingInput,
  type TaxMappingJobMetrics,
  type TaxMappingTelemetryEvent,
} from '../jobs/tax_jurisdiction_mapping/index';

export const TAX_JURISDICTION_MAP_PATH = '/api/v1/tax/jurisdiction/map';
export const TAX_JURISDICTION_AUDIT_PATH = '/api/v1/tax/jurisdiction/audit';
export const TAX_JURISDICTION_AUDIT_VERIFY_PATH = '/api/v1/tax/jurisdiction/audit/verify';
export const MAX_TAX_MAPPING_REQUEST_BYTES = 16_384;

export type TaxHandlerOutcome = 'ok' | 'invalid' | 'rejected' | 'error';

export interface TaxJurisdictionHandlerOptions {
  readonly job: TaxJurisdictionMappingJob;
  readonly now?: () => number;
  readonly log?: (line: string, outcome: TaxHandlerOutcome) => void;
}

export interface TaxJurisdictionHandlerEnv {
  readonly TAX_AUDIT_SIGNING_KEY_ID?: string;
  readonly TAX_AUDIT_SIGNING_SECRET?: string;
}

function defaultLog(line: string, outcome: TaxHandlerOutcome): void {
  if (outcome === 'ok') console.info(line);
  else if (outcome === 'invalid' || outcome === 'rejected') console.warn(line);
  else console.error(line);
}

function parseJsonBytes(bytes: Uint8Array | null): { ok: true; value: unknown } | { ok: false } {
  try {
    const raw = new TextDecoder().decode(bytes ?? new Uint8Array());
    if (!raw.trim()) return { ok: false };
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

export class TaxJurisdictionMappingHandler {
  private readonly job: TaxJurisdictionMappingJob;
  private readonly now: () => number;
  private readonly log: (line: string, outcome: TaxHandlerOutcome) => void;

  constructor(options: TaxJurisdictionHandlerOptions) {
    this.job = options.job;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? defaultLog;
  }

  async fetch(request: Request): Promise<Response> {
    const startedAt = this.now();
    const traceId = request.headers.get('cf-ray') ?? crypto.randomUUID();
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    const finish = (
      response: Response,
      outcome: TaxHandlerOutcome,
      extraHeaders?: Record<string, string>,
    ): Response => {
      response.headers.set('X-Trace-Id', traceId);
      response.headers.set('Cache-Control', 'no-store');
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) {
          response.headers.set(k, v);
        }
      }
      this.log(
        JSON.stringify({
          event: 'worker.tax_jurisdiction_mapping.http',
          method: request.method,
          path: pathname,
          outcome,
          status: response.status,
          durationMs: this.now() - startedAt,
          traceId,
        }),
        outcome,
      );
      return response;
    };

    const reject = (status: number, message: string, allow?: string): Response =>
      finish(
        createEdgeErrorResponse(
          {
            code: status === 422 ? 'ERR_UNSUPPORTED_JURISDICTION' : 'ERR_VALIDATION_FAILED',
            message,
            status,
            requestId: traceId,
          },
          allow ? { Allow: allow } : {},
        ),
        status === 422 ? 'rejected' : 'invalid',
      );

    if (pathname === TAX_JURISDICTION_MAP_PATH) {
      if (request.method !== 'POST') return reject(405, 'Use POST', 'POST');

      const bytes = await readRequestBodyWithinLimit(request, MAX_TAX_MAPPING_REQUEST_BYTES);
      if (bytes === 'too-large') {
        return reject(413, `Request body exceeds ${MAX_TAX_MAPPING_REQUEST_BYTES} bytes`);
      }

      const parsed = parseJsonBytes(bytes);
      if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
        return reject(400, 'Request body must be a JSON object');
      }

      const raw = parsed.value as Partial<TaxJurisdictionMappingInput>;
      const result = await this.job.map({
        idempotencyKey:
          raw.idempotencyKey ?? request.headers.get('idempotency-key') ?? '',
        tenantId: raw.tenantId ?? '',
        transactionId: raw.transactionId ?? '',
        amountMinor: raw.amountMinor as number,
        currency: raw.currency ?? '',
        sellerCountry: raw.sellerCountry ?? '',
        billingCountry: raw.billingCountry ?? '',
        billingRegion: raw.billingRegion,
        ipCountry: raw.ipCountry ?? request.headers.get('cf-ipcountry') ?? undefined,
        paymentMethodCountry: raw.paymentMethodCountry,
        buyerTaxId: raw.buyerTaxId,
        taxExemptCertificateId: raw.taxExemptCertificateId,
        productCategory: raw.productCategory,
        correlationId: raw.correlationId ?? traceId,
      });

      const auditHeaders: Record<string, string> = {};
      if (result.auditEntry) {
        auditHeaders['X-Audit-Entry-Hash'] = result.auditEntry.entryHash;
        auditHeaders['X-Audit-Signature'] = result.auditEntry.signature;
      }

      if (!result.ok) {
        return finish(
          createEdgeErrorResponse({
            code: result.code,
            message: result.error ?? 'Tax jurisdiction mapping rejected',
            status: result.status,
            requestId: traceId,
          }),
          result.status === 422 ? 'rejected' : 'invalid',
          auditHeaders,
        );
      }

      return finish(
        Response.json(
          {
            code: result.code,
            deduplicated: result.deduplicated,
            decision: result.decision,
            auditEntry: result.auditEntry,
          },
          { status: 200 },
        ),
        'ok',
        auditHeaders,
      );
    }

    if (pathname === TAX_JURISDICTION_AUDIT_PATH) {
      if (request.method !== 'GET') return reject(405, 'Use GET', 'GET');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '100');
      if (!Number.isFinite(offset) || offset < 0 || !Number.isFinite(limit) || limit <= 0) {
        return reject(400, 'offset must be >= 0 and limit must be > 0');
      }
      const entries = this.job.getAuditTrail(offset, limit);
      const metrics = this.job.getMetrics();
      return finish(
        Response.json(
          {
            headHash: this.job.getAuditHeadHash(),
            totalEntries: metrics.auditEntriesCount,
            entries,
            metrics,
          },
          { status: 200 },
        ),
        'ok',
      );
    }

    if (pathname === TAX_JURISDICTION_AUDIT_VERIFY_PATH) {
      if (request.method !== 'POST') return reject(405, 'Use POST', 'POST');

      const bytes = await readRequestBodyWithinLimit(request, MAX_TAX_MAPPING_REQUEST_BYTES * 8);
      if (bytes === 'too-large') {
        return reject(413, `Request body exceeds ${MAX_TAX_MAPPING_REQUEST_BYTES * 8} bytes`);
      }

      let entriesToVerify: readonly SignedTaxAuditEntry[] | undefined;
      if (bytes && bytes.byteLength > 0) {
        const parsed = parseJsonBytes(bytes);
        if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
          return reject(400, 'Verification body must be JSON');
        }
        const bodyObj = parsed.value as { entries?: unknown };
        if (bodyObj.entries !== undefined) {
          if (!Array.isArray(bodyObj.entries)) {
            return reject(400, 'entries must be an array of SignedTaxAuditEntry');
          }
          entriesToVerify = bodyObj.entries as SignedTaxAuditEntry[];
        }
      }

      const verification = await this.job.verifyAuditTrail(entriesToVerify, traceId);
      return finish(
        Response.json(verification, { status: verification.valid ? 200 : 422 }),
        verification.valid ? 'ok' : 'rejected',
      );
    }

    return finish(
      createEdgeErrorResponse({
        code: 'ERR_NOT_FOUND',
        message: `Unknown tax jurisdiction route: ${pathname}`,
        status: 404,
        requestId: traceId,
      }),
      'invalid',
    );
  }

  getMetrics(): TaxMappingJobMetrics {
    return this.job.getMetrics();
  }
}

/**
 * Convenience stateless-style entrypoint when constructing a handler from Worker env bindings.
 * Returns 503 if the signing secret is not configured in env.
 */
export async function handleTaxJurisdictionMappingRequest(
  request: Request,
  env: TaxJurisdictionHandlerEnv,
  options: {
    readonly now?: () => number;
    readonly log?: (line: string, outcome: TaxHandlerOutcome) => void;
    readonly onEvent?: (event: TaxMappingTelemetryEvent) => void;
  } = {},
): Promise<Response> {
  const traceId = request.headers.get('cf-ray') ?? crypto.randomUUID();
  if (!env.TAX_AUDIT_SIGNING_SECRET?.trim()) {
    return createEdgeErrorResponse({
      code: 'ERR_SIGNING_UNCONFIGURED',
      message: 'TAX_AUDIT_SIGNING_SECRET is not configured',
      status: 503,
      requestId: traceId,
    });
  }

  const job = new TaxJurisdictionMappingJob({
    signingKey: {
      keyId: env.TAX_AUDIT_SIGNING_KEY_ID?.trim() || 'tax-audit-v1',
      secret: env.TAX_AUDIT_SIGNING_SECRET,
    },
    now: options.now,
    onEvent: options.onEvent,
  });
  const handler = new TaxJurisdictionMappingHandler({
    job,
    now: options.now,
    log: options.log,
  });
  return handler.fetch(request);
}
