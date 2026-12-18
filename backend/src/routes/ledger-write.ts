/**
 * Ledger write endpoints behind the nonce-bound replay guard (#1830).
 *
 *   POST /api/v1/ledger/nonces   -> 201 { data: { nonce, expiresAt } }
 *   POST /api/v1/ledger/entries  -> 201 { data: LedgerEntry }
 *
 * Both require an authenticated principal; the nonce is bound to it. Error
 * codes and statuses are documented in backend/docs/LEDGER_WRITE.md.
 */
import express, { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import {
  InMemoryLedgerStore,
  InMemoryNonceStore,
  LedgerWriteService,
  toLedgerHttpResult,
} from '../services/ledger_write.js';

/** Writes are small; anything larger is hostile and is cut off before parsing. */
const MAX_BODY = '4kb';

export function createLedgerWriteRouter(
  service: LedgerWriteService = new LedgerWriteService({
    nonces: new InMemoryNonceStore(),
    ledger: new InMemoryLedgerStore(),
  }),
): Router {
  const router = Router();
  router.use(authMiddleware);
  router.use(express.json({ limit: MAX_BODY }));

  router.post('/nonces', async (req: Request, res: Response) => {
    const result = await toLedgerHttpResult(() => service.issueNonce(req.user?.id), 201);
    res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
  });

  router.post('/entries', async (req: Request, res: Response) => {
    const result = await toLedgerHttpResult(() => service.write(req.user?.id, req.body), 201);
    res.status(result.status).set('Cache-Control', 'no-store').json(result.body);
  });

  return router;
}

export const ledgerWriteRouter = createLedgerWriteRouter();
