import { Router, type Request, type RequestHandler, type Response } from 'express';
import { createModuleLogger } from '../../middleware/logger.js';
import { requireServiceToken } from '../../middleware/serviceAuth.js';
import { quotaService } from '../../services/quota.js';
import {
  QuotaSnapshotSchema,
  buildQuotaSnapshot,
  type QuotaSnapshotSource,
} from '../../lib/quota_snapshot/index.js';

/**
 * GET /api/v1/quota/snapshot (#1792)
 *
 * Every provider's hourly, daily and burst quota in one versioned document.
 * The response is validated against `QuotaSnapshotSchema` before it leaves,
 * so a bug in the builder becomes a 500 here instead of a malformed document
 * downstream. Requires a service token with scope `internal:quota-read`.
 */

const log = createModuleLogger('quota-snapshot');

export const QUOTA_SNAPSHOT_SCOPE = 'internal:quota-read';

export interface QuotaSnapshotRouterOptions {
  source?: QuotaSnapshotSource;
  /** Clock in milliseconds; defaults to Date.now. */
  now?: () => number;
  auth?: RequestHandler;
}

export function createQuotaSnapshotRouter(options: QuotaSnapshotRouterOptions = {}): Router {
  const source = options.source ?? quotaService;
  const now = options.now ?? Date.now;
  const router = Router();

  router.get('/', options.auth ?? requireServiceToken(QUOTA_SNAPSHOT_SCOPE), (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    let built: unknown;
    try {
      built = buildQuotaSnapshot(source, now());
    } catch (error) {
      log.error({ err: error }, 'quota snapshot could not be built');
      return res.status(500).json({ error: 'quota snapshot unavailable' });
    }
    const parsed = QuotaSnapshotSchema.safeParse(built);
    if (!parsed.success) {
      log.error({ issues: parsed.error.issues }, 'quota snapshot failed its schema');
      return res.status(500).json({ error: 'quota snapshot unavailable' });
    }
    const exhausted = parsed.data.providers.filter((p) => p.status === 'exhausted').map((p) => p.providerId);
    if (exhausted.length > 0) log.warn({ exhausted }, 'provider quota exhausted');
    if (parsed.data.degraded) {
      log.warn({ unavailableProviders: parsed.data.unavailableProviders }, 'quota snapshot is partially available');
    }
    return res.json(parsed.data);
  });

  return router;
}
