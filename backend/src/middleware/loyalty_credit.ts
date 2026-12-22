/**
 * Express integration for loyalty-credit webhooks (#1737).
 *
 * This middleware preserves the raw request body for signature verification
 * and exposes a ready-to-mount receiver route.
 */
import express, { type Request, type RequestHandler, type Response } from 'express';
import {
  LoyaltyCreditWebhookReceiver,
  LOYALTY_CREDIT_SIGNATURE_HEADER,
  type LoyaltyCreditWebhookOptions,
} from '../webhooks/loyalty_credit.js';

declare global {
  namespace Express {
    interface Request {
      rawBody?: string;
    }
  }
}

export function captureLoyaltyCreditRawBody(req: Request, _res: Response, buf: Buffer): void {
  if (buf?.length) req.rawBody = buf.toString('utf8');
}

export function loyaltyCreditWebhookMiddleware(
  receiver: LoyaltyCreditWebhookReceiver,
  signatureHeader = LOYALTY_CREDIT_SIGNATURE_HEADER,
): RequestHandler {
  return (req: Request, res: Response) => {
    const rawBody = req.rawBody ?? (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
    const header = req.headers[signatureHeader];
    const signature = typeof header === 'string' ? header : Array.isArray(header) ? header[0] : undefined;
    const result = receiver.handle(rawBody, signature);
    res.setHeader('X-Webhook-Receipt', result.duplicate ? 'duplicate' : 'accepted');
    res.status(result.status).json(result.body);
  };
}

export interface LoyaltyCreditRouterOptions extends LoyaltyCreditWebhookOptions {
  path?: string;
  authenticate?: RequestHandler;
}

export function createLoyaltyCreditRouter(options: LoyaltyCreditRouterOptions = {}) {
  const router = express.Router();
  const { path = '/webhooks', authenticate, ...receiverOptions } = options;
  const receiver = new LoyaltyCreditWebhookReceiver(receiverOptions);
  const handler = loyaltyCreditWebhookMiddleware(receiver);
  const parser = express.json({ verify: captureLoyaltyCreditRawBody, limit: '16kb' });
  router.post(path, ...(authenticate ? [authenticate] : []), parser, handler);
  return { router, receiver };
}
