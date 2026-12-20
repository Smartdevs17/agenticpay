import { Router, type ErrorRequestHandler, type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/errorHandler.js';
import { describeIssues, merchantDashboardMetricRequestSchema, type ValidationIssue } from './contract.js';
import type { MerchantDashboardRepository } from './repository.js';
import { runMerchantDashboardAction } from './service.js';
import type { MetricsSink } from '../services/settlementProof.js';

/** The subset of a pino logger used here. */
export interface RouteLogger {
  info(details: object, message: string): void;
  warn(details: object, message: string): void;
  error(details: object, message: string): void;
}

export interface MerchantDashboardMetricRouterDeps {
  repository: MerchantDashboardRepository;
  metrics: MetricsSink;
  log: RouteLogger;
  now?: () => Date;
}

type Outcome = 'ready' | 'wallet_not_linked' | 'invalid' | 'unauthenticated' | 'not_found' | 'error';

function countRequest(metrics: MetricsSink, action: string, outcome: Outcome): void {
  metrics.increment('merchant_dashboard_metric.requests', 1, { action, outcome });
}

// The shared log redactor copies only enumerable keys, so a nested Error would be logged as {}.
function errorFields(err: unknown): object {
  return err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : { message: String(err) };
}

// Sent directly instead of thrown as AppError: the stale errorHandler.js can
// break the shared handler's instanceof check, and it turns Prisma codes into 400s.
// requestId is the correlation middleware's trace ID, as on edge errors, so
// support can find the log lines.
function sendError(res: Response, status: number, code: string, message: string, details?: ValidationIssue[]): void {
  const traceId = res.getHeader('X-Trace-Id');
  res
    .status(status)
    .set('Cache-Control', 'no-store')
    .json({
      error: {
        code,
        message,
        status,
        ...(details ? { details } : {}),
        ...(typeof traceId === 'string' ? { requestId: traceId } : {}),
      },
    });
}

/** Answers authMiddleware's errors, for the same reason: their codes would also become 400s. */
function createAuthErrorHandler(deps: Pick<MerchantDashboardMetricRouterDeps, 'metrics' | 'log'>): ErrorRequestHandler {
  return (err, _req, res, _next) => {
    const { statusCode, code, message } = (err ?? {}) as { statusCode?: number; code?: string; message?: string };
    if (statusCode === 401) {
      countRequest(deps.metrics, 'unknown', 'unauthenticated');
      deps.log.warn({ action: 'unknown', reason: code }, 'Unauthenticated merchant dashboard metric request');
      sendError(res, 401, 'ERR_AUTH_UNAUTHENTICATED', message ?? 'Authentication required');
      return;
    }
    countRequest(deps.metrics, 'unknown', 'error');
    deps.log.error({ action: 'unknown', err: errorFields(err) }, 'Merchant dashboard metric failed');
    sendError(res, 500, 'ERR_INTERNAL', 'Merchant dashboard metrics are unavailable');
  };
}

/**
 * POST / with one action from contract.ts; responds `{ data: result }`.
 * Mounted at MERCHANT_DASHBOARD_METRIC_PATH. Expects JSON bodies to be parsed
 * by the app-level express.json().
 */
export function createMerchantDashboardMetricRouter(deps: MerchantDashboardMetricRouterDeps): Router {
  const router = Router();
  router.use(authMiddleware, createAuthErrorHandler(deps));

  router.post(
    '/',
    asyncHandler(async (req: Request, res: Response) => {
      const startedAt = performance.now();
      const record = (action: string, outcome: Outcome): number => {
        const durationMs = Math.round(performance.now() - startedAt);
        countRequest(deps.metrics, action, outcome);
        deps.metrics.distribution('merchant_dashboard_metric.duration_ms', durationMs, { action });
        return durationMs;
      };

      if (!req.user) {
        sendError(res, 401, 'ERR_AUTH_UNAUTHENTICATED', 'Authentication required');
        return;
      }

      const parsed = merchantDashboardMetricRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        const durationMs = record('unknown', 'invalid');
        const issues = describeIssues(parsed.error);
        deps.log.warn(
          { action: 'unknown', paths: issues.map((issue) => issue.path), durationMs },
          'Invalid merchant dashboard metric request',
        );
        sendError(res, 400, 'ERR_VALIDATION_FAILED', 'Invalid merchant dashboard metric request', issues);
        return;
      }

      const { action } = parsed.data;
      let result;
      try {
        result = await runMerchantDashboardAction(parsed.data, req.user, {
          repository: deps.repository,
          now: deps.now,
          onInvalidTimeZone: (timeZone) => deps.log.warn({ action, timeZone }, 'Invalid user timezone, using UTC'),
        });
      } catch (err) {
        const durationMs = record(action, 'error');
        deps.log.error({ action, durationMs, err: errorFields(err) }, 'Merchant dashboard metric failed');
        sendError(res, 500, 'ERR_INTERNAL', 'Merchant dashboard metrics are unavailable');
        return;
      }

      if (!result.ok) {
        const durationMs = record(action, 'not_found');
        deps.log.warn({ action, durationMs }, 'Merchant not found in caller tenant');
        sendError(res, result.error.statusCode, result.error.code, result.error.message);
        return;
      }

      const { value } = result;
      const durationMs = record(action, value.status);
      deps.log.info({ action, result: value.status, durationMs }, 'Merchant dashboard metric served');
      res.set('Cache-Control', 'no-store').json({ data: value });
    }),
  );

  return router;
}

/**
 * The app-level express.json() rejects unreadable bodies before the router runs,
 * and the shared error handler would answer 500. Mount this before that handler.
 */
export function createBodyErrorHandler(
  deps: Pick<MerchantDashboardMetricRouterDeps, 'metrics' | 'log'>,
): ErrorRequestHandler {
  return (err, _req, res, next) => {
    // body-parser errors carry a `type` and an exposable 4xx status.
    const { type, status, expose } = (err ?? {}) as { type?: unknown; status?: number; expose?: boolean };
    if (typeof type !== 'string' || !expose || !status || status < 400 || status >= 500) {
      next(err);
      return;
    }
    countRequest(deps.metrics, 'unknown', 'invalid');
    deps.log.warn({ action: 'unknown', reason: type }, 'Unreadable merchant dashboard metric body');
    if (type === 'entity.too.large') {
      sendError(res, 413, 'ERR_VALIDATION_FAILED', 'Request body is too large');
    } else {
      sendError(res, 400, 'ERR_VALIDATION_FAILED', 'Request body must be JSON');
    }
  };
}
