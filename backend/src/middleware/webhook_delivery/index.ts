/**
 * Express middleware and management router for webhook delivery & fan-out (#1717).
 */
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import {
  MAX_WEBHOOK_BODY_BYTES,
  WEBHOOK_DELIVERY_SIGNATURE_HEADER,
  WEBHOOK_DELIVERY_TOLERANCE_SECONDS,
  WebhookDeliveryEngine,
  verifyWebhookDeliverySignature,
  type FanoutDispatchReport,
  type WebhookDeliveryEngineOptions,
  type WebhookEvent,
} from '../../webhooks/webhook_delivery.js';

declare global {
  namespace Express {
    interface Request {
      rawBody?: string;
      webhookDeliveryVerified?: { timestamp: number };
    }
  }
}

export function captureWebhookDeliveryRawBody(req: Request, _res: Response, buf: Buffer): void {
  if (buf?.length) req.rawBody = buf.toString('utf8');
}

export interface VerifyWebhookDeliveryMiddlewareOptions {
  secrets: readonly string[];
  signatureHeader?: string;
  toleranceSeconds?: number;
  maxBodyBytes?: number;
  now?: () => number;
}

/**
 * Verifies inbound signed webhook delivery requests using timing-safe HMAC-SHA256.
 */
export function verifyWebhookDeliveryMiddleware(
  options: VerifyWebhookDeliveryMiddlewareOptions,
): RequestHandler {
  const headerName = (options.signatureHeader ?? WEBHOOK_DELIVERY_SIGNATURE_HEADER).toLowerCase();
  const toleranceSeconds = options.toleranceSeconds ?? WEBHOOK_DELIVERY_TOLERANCE_SECONDS;
  const maxBodyBytes = options.maxBodyBytes ?? MAX_WEBHOOK_BODY_BYTES;
  const now = options.now ?? Date.now;

  return (req: Request, res: Response, next: NextFunction) => {
    const rawBody = req.rawBody ?? (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
    if (Buffer.byteLength(rawBody, 'utf8') > maxBodyBytes) {
      res.status(413).json({ error: { code: 'payload_too_large' } });
      return;
    }

    const rawHeader = req.headers[headerName];
    const signature = typeof rawHeader === 'string' ? rawHeader : Array.isArray(rawHeader) ? rawHeader[0] : undefined;
    const verification = verifyWebhookDeliverySignature(
      signature,
      rawBody,
      options.secrets,
      Math.floor(now() / 1000),
      toleranceSeconds,
    );

    if (!verification.ok) {
      const status = verification.reason === 'unconfigured' ? 503 : 401;
      res.status(status).json({ error: { code: `signature_${verification.reason}` } });
      return;
    }

    req.webhookDeliveryVerified = { timestamp: verification.timestamp };
    next();
  };
}

export type DispatchWebhookEventFn = (event: Omit<WebhookEvent, 'traceId'> & { traceId?: string }) => Promise<FanoutDispatchReport>;

/**
 * Attaches a request-scoped `dispatchWebhookEvent` helper to `res.locals`
 * that automatically propagates `x-request-id` / `x-trace-id` headers.
 */
export function webhookDeliveryFanoutMiddleware(engine: WebhookDeliveryEngine): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const reqTrace =
      (typeof req.headers['x-trace-id'] === 'string' ? req.headers['x-trace-id'] : undefined) ??
      (typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined);

    const dispatch: DispatchWebhookEventFn = (event) =>
      engine.dispatch({
        ...event,
        traceId: event.traceId ?? reqTrace,
      });

    res.locals.dispatchWebhookEvent = dispatch;
    next();
  };
}

export interface WebhookDeliveryRouterOptions extends WebhookDeliveryEngineOptions {
  engine?: WebhookDeliveryEngine;
  authenticate?: RequestHandler;
}

const VALIDATION_ERROR_PREFIXES = [
  'invalid_',
  'insecure_protocol',
  'credentials_not_allowed',
  'disallowed_private_host',
  'secret_too_short',
  'events_required',
];

function isValidationError(message: string): boolean {
  return VALIDATION_ERROR_PREFIXES.some((prefix) => message.startsWith(prefix));
}

/**
 * Mountable Express router for managing webhook subscriptions, triggering
 * fan-out deliveries, inspecting/replaying DLQ entries, and scraping metrics.
 */
export function createWebhookDeliveryRouter(options: WebhookDeliveryRouterOptions = {}) {
  const { engine: providedEngine, authenticate, ...engineOptions } = options;
  const engine = providedEngine ?? new WebhookDeliveryEngine(engineOptions);
  const router = express.Router();
  const guard = authenticate ? [authenticate] : [];

  router.use(express.json({ verify: captureWebhookDeliveryRawBody, limit: '64kb' }));
  router.use(webhookDeliveryFanoutMiddleware(engine));

  router.post('/subscriptions', ...guard, (req: Request, res: Response) => {
    try {
      const created = engine.registerSubscription(req.body ?? {});
      res.status(201).json({ subscription: created });
    } catch (err) {
      const code = err instanceof Error ? err.message : 'invalid_subscription';
      res.status(isValidationError(code) ? 400 : 500).json({ error: { code } });
    }
  });

  router.get('/subscriptions', ...guard, (req: Request, res: Response) => {
    const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
    res.status(200).json({ subscriptions: engine.listSubscriptions(tenantId) });
  });

  router.delete('/subscriptions/:id', ...guard, (req: Request, res: Response) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const removed = engine.removeSubscription(id);
    if (!removed) {
      res.status(404).json({ error: { code: 'subscription_not_found' } });
      return;
    }
    res.status(200).json({ deleted: true, id });
  });

  router.post('/dispatch', ...guard, async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const dispatchFn = res.locals.dispatchWebhookEvent as DispatchWebhookEventFn;
    try {
      const report = await dispatchFn({
        id: body.id,
        type: body.type,
        tenantId: body.tenantId,
        payload: body.payload && typeof body.payload === 'object' ? body.payload : {},
        occurredAt: typeof body.occurredAt === 'number' ? body.occurredAt : undefined,
        traceId: typeof body.traceId === 'string' ? body.traceId : undefined,
      });

      const status =
        report.failed === 0
          ? 200
          : report.succeeded > 0 || report.deduplicated > 0
            ? 207
            : 502;
      res.status(status).json({ report });
    } catch (err) {
      const code = err instanceof Error ? err.message : 'dispatch_failed';
      const status = code === 'payload_too_large' ? 413 : isValidationError(code) ? 400 : 500;
      res.status(status).json({ error: { code } });
    }
  });

  router.get('/dlq', ...guard, (req: Request, res: Response) => {
    const tenantId = typeof req.query.tenantId === 'string' ? req.query.tenantId : undefined;
    res.status(200).json({ entries: engine.getDeadLetters(tenantId) });
  });

  router.post('/dlq/:deliveryId/replay', ...guard, async (req: Request, res: Response) => {
    const deliveryId = Array.isArray(req.params.deliveryId) ? req.params.deliveryId[0] : req.params.deliveryId;
    const result = await engine.replayDeadLetter(deliveryId);
    if (!result) {
      res.status(404).json({ error: { code: 'dead_letter_not_found' } });
      return;
    }
    res.status(result.status === 'delivered' ? 200 : 502).json({ result });
  });

  router.get('/metrics', ...guard, (_req: Request, res: Response) => {
    res.status(200).json({ metrics: engine.getMetrics() });
  });

  return { router, engine };
}

export * from '../../webhooks/webhook_delivery.js';
