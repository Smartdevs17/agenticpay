import express, { Router, type Request, type RequestHandler, type Response } from 'express';
import { createModuleLogger } from '../../middleware/logger.js';
import { requireServiceToken } from '../../middleware/serviceAuth.js';
import { AbuseReportIntake } from './abuse_reports.js';
import { MandateError, MandateRegistry } from './mandates.js';
import {
  DIRECT_DEBIT_SIGNATURE_HEADER,
  parseWebhookSecrets,
  verifyDirectDebitSignature,
} from './signature.js';

/**
 * Direct debit mandate webhooks, abuse-report intake and the audit feed (#1835).
 *
 *   POST /api/v1/direct-debit/webhooks        signed provider events
 *   POST /api/v1/direct-debit/abuse-reports   public, rate-limited intake
 *   GET  /api/v1/direct-debit/audit?after=N   hash-chained audit feed, edge service token only
 *
 * Mounted before the global JSON parser so the webhook can verify the HMAC
 * over the raw body.
 */

const log = createModuleLogger('direct-debit-mandate');

export const DIRECT_DEBIT_AUDIT_SCOPE = 'edge:direct-debit-audit';
const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AMOUNT = /^[1-9][0-9]{0,37}$/;
const REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_REMEMBERED_EVENTS = 50_000;

export interface DirectDebitWebhookMetrics {
  received: number;
  rejectedSignature: Record<string, number>;
  duplicates: number;
  invalid: number;
  applied: Record<string, number>;
  refused: Record<string, number>;
}

export interface DirectDebitRouterOptions {
  registry?: MandateRegistry;
  intake?: AbuseReportIntake;
  /** Defaults to DIRECT_DEBIT_WEBHOOK_SECRETS. */
  webhookSecrets?: readonly string[];
  /** Defaults to DIRECT_DEBIT_ABUSE_FINGERPRINT_SECRET. */
  fingerprintSecret?: string;
  /** Override for tests; defaults to the edge service-token check. */
  auditAuth?: RequestHandler;
  now?: () => number;
}

export interface DirectDebitRouter {
  router: Router;
  registry: MandateRegistry;
  intake: AbuseReportIntake | undefined;
  metrics: DirectDebitWebhookMetrics;
}

// Same contract as middleware/webhookVerification's captureRawBody, kept local so
// this router does not pull in the generic webhook pipeline.
function captureRawBody(req: Request, _res: Response, buf: Buffer): void {
  if (buf?.length) req.rawBody = buf.toString('utf8');
}

type WebhookEvent = { id: string; type: string; data: Record<string, unknown> };

export function createDirectDebitMandateRouter(options: DirectDebitRouterOptions = {}): DirectDebitRouter {
  const now = options.now ?? Date.now;
  const registry = options.registry ?? new MandateRegistry();
  const secrets = options.webhookSecrets ?? parseWebhookSecrets(process.env.DIRECT_DEBIT_WEBHOOK_SECRETS);
  const fingerprintSecret = options.fingerprintSecret ?? process.env.DIRECT_DEBIT_ABUSE_FINGERPRINT_SECRET;
  const intake = options.intake ?? (fingerprintSecret && fingerprintSecret.length >= 32
    ? new AbuseReportIntake(registry, { fingerprintSecret })
    : undefined);
  const metrics: DirectDebitWebhookMetrics = { received: 0, rejectedSignature: {}, duplicates: 0, invalid: 0, applied: {}, refused: {} };
  // Event id -> the response we gave, so a provider retry gets the same answer.
  const seenEvents = new Map<string, { at: number; status: number; body: unknown }>();

  if (secrets.length === 0) log.warn('DIRECT_DEBIT_WEBHOOK_SECRETS is not set; direct debit webhooks will be refused');
  if (!intake) log.warn('DIRECT_DEBIT_ABUSE_FINGERPRINT_SECRET is not set; abuse-report intake is disabled');

  const router = Router();

  router.post('/webhooks', express.json({ verify: captureRawBody, limit: '64kb' }), (req: Request, res: Response) => {
    metrics.received += 1;
    const at = now();
    const signature = verifyDirectDebitSignature(
      req.header(DIRECT_DEBIT_SIGNATURE_HEADER),
      req.rawBody,
      secrets,
      Math.floor(at / 1000),
    );
    if (!signature.ok) {
      metrics.rejectedSignature[signature.reason] = (metrics.rejectedSignature[signature.reason] ?? 0) + 1;
      log.warn({ reason: signature.reason }, 'direct debit webhook signature rejected');
      const status = signature.reason === 'unconfigured' ? 503 : 401;
      res.status(status).json({ error: { code: status === 503 ? 'WEBHOOK_UNCONFIGURED' : 'INVALID_SIGNATURE' } });
      return;
    }

    const event = parseEvent(req.body);
    if (!event) {
      metrics.invalid += 1;
      res.status(400).json({ error: { code: 'INVALID_EVENT' } });
      return;
    }

    pruneSeen(seenEvents, at);
    const previous = seenEvents.get(event.id);
    if (previous) {
      metrics.duplicates += 1;
      log.info({ eventId: event.id, type: event.type }, 'duplicate direct debit webhook replayed');
      res.setHeader('Idempotent-Replayed', 'true');
      res.status(previous.status).json(previous.body);
      return;
    }

    let status: number;
    let responseBody: unknown;
    try {
      const result = applyEvent(registry, event, at);
      metrics.applied[event.type] = (metrics.applied[event.type] ?? 0) + 1;
      log.info({ eventId: event.id, type: event.type, mandateId: result.mandateId, status: result.status }, 'direct debit webhook applied');
      status = 200;
      responseBody = { received: true, ...result };
    } catch (error) {
      if (!(error instanceof MandateError)) throw error;
      metrics.refused[error.code] = (metrics.refused[error.code] ?? 0) + 1;
      log.warn({ eventId: event.id, type: event.type, code: error.code }, 'direct debit webhook refused');
      status = error.code === 'MANDATE_NOT_FOUND' ? 404 : error.code === 'INVALID_MANDATE' || error.code === 'INVALID_DEBIT' ? 422 : 409;
      responseBody = { error: { code: error.code, message: error.message } };
    }
    // Decisions are final for an event id: a retry must not flip a refusal into an acceptance.
    seenEvents.set(event.id, { at, status, body: responseBody });
    res.status(status).json(responseBody);
  });

  router.post('/abuse-reports', express.json({ limit: '8kb' }), (req: Request, res: Response) => {
    if (!intake) {
      res.status(503).json({ error: { code: 'ABUSE_INTAKE_UNAVAILABLE' } });
      return;
    }
    const outcome = intake.submit(req.body, req.ip ?? req.socket.remoteAddress ?? '', now());
    switch (outcome.status) {
      case 'invalid':
        res.status(400).json({ error: { code: 'INVALID_ABUSE_REPORT', message: outcome.reason } });
        return;
      case 'rate_limited':
        log.warn('direct debit abuse report rate limited');
        res.setHeader('Retry-After', String(outcome.retryAfterSeconds));
        res.status(429).json({ error: { code: 'RATE_LIMITED' } });
        return;
      default:
        if (outcome.status === 'accepted' && outcome.escalated) {
          log.warn({ reportId: outcome.reportId }, 'direct debit mandate moved to review after abuse reports');
        }
        // Same answer for known and unknown references, and for duplicates.
        res.status(202).json({ data: { reportId: outcome.reportId, status: 'received' } });
    }
  });

  router.get('/audit', options.auditAuth ?? requireServiceToken(DIRECT_DEBIT_AUDIT_SCOPE), (req: Request, res: Response) => {
    const after = Number(req.query.after ?? -1);
    const limit = Math.min(Math.max(Number(req.query.limit ?? 500) || 500, 1), 1000);
    if (!Number.isSafeInteger(after) || after < -1) {
      res.status(400).json({ error: { code: 'INVALID_CURSOR' } });
      return;
    }
    const entries = registry.audit.since(after, limit);
    const anchor = after < 0 ? null : registry.audit.since(after - 1, 1)[0] ?? null;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      data: {
        entries,
        anchor: anchor && anchor.seq === after ? { seq: anchor.seq, hash: anchor.hash } : null,
        head: registry.audit.head,
        size: registry.audit.size,
      },
    });
  });

  return { router, registry, intake, metrics };
}

export const DIRECT_DEBIT_EVENT_TYPES = [
  'mandate.created',
  'mandate.activated',
  'mandate.cancelled',
  'mandate.disputed',
  'debit.requested',
] as const;

function parseEvent(body: unknown): WebhookEvent | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const { id, type, data } = body as Record<string, unknown>;
  if (typeof id !== 'string' || !EVENT_ID.test(id)) return undefined;
  if (typeof type !== 'string' || !(DIRECT_DEBIT_EVENT_TYPES as readonly string[]).includes(type)) return undefined;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined;
  return { id, type, data: data as Record<string, unknown> };
}

function str(value: unknown): string {
  if (typeof value !== 'string') throw new MandateError('INVALID_MANDATE', 'expected a string field');
  return value;
}

function amount(value: unknown, code: 'INVALID_MANDATE' | 'INVALID_DEBIT'): bigint {
  if (typeof value !== 'string' || !AMOUNT.test(value)) throw new MandateError(code, 'amounts are positive integer strings in minor units');
  return BigInt(value);
}

function applyEvent(registry: MandateRegistry, event: WebhookEvent, at: number): { mandateId: string; status: string } {
  const { data } = event;
  switch (event.type) {
    case 'mandate.created': {
      const mandate = registry.create(
        {
          id: str(data.mandateId),
          reference: str(data.reference),
          merchantId: str(data.merchantId),
          currency: str(data.currency),
          maxAmountMinor: amount(data.maxAmountMinor, 'INVALID_MANDATE'),
        },
        at,
      );
      return { mandateId: mandate.id, status: mandate.status };
    }
    case 'mandate.activated':
    case 'mandate.cancelled':
    case 'mandate.disputed': {
      const transition = event.type === 'mandate.activated' ? 'activate' : event.type === 'mandate.cancelled' ? 'cancel' : 'suspend';
      const mandate = registry.transition(str(data.mandateId), transition, 'provider', at, {
        eventId: event.id,
        ...(event.type === 'mandate.disputed' ? { reason: 'provider_dispute' } : {}),
      });
      return { mandateId: mandate.id, status: mandate.status };
    }
    case 'debit.requested': {
      const result = registry.recordDebit(
        {
          debitId: typeof data.debitId === 'string' ? data.debitId : '',
          mandateId: str(data.mandateId),
          amountMinor: amount(data.amountMinor, 'INVALID_DEBIT'),
          currency: typeof data.currency === 'string' ? data.currency : '',
        },
        at,
      );
      return { mandateId: result.mandate.id, status: result.status };
    }
    default:
      throw new MandateError('INVALID_MANDATE', 'unsupported event type');
  }
}

function pruneSeen(seen: Map<string, { at: number }>, at: number): void {
  // Insertion order is arrival order, so the oldest entries are first.
  for (const [id, entry] of seen) {
    if (at - entry.at <= REPLAY_WINDOW_MS && seen.size <= MAX_REMEMBERED_EVENTS) break;
    seen.delete(id);
  }
}
