import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';

// The worker forwards the caller's bearer token; here it names the principal
// as "Bearer <user>:<tenant>". Without one the real authMiddleware decides.
vi.mock('../../middleware/auth.js', async (importActual) => {
  const { authMiddleware } = await importActual<typeof import('../../middleware/auth.js')>();
  return {
    authMiddleware: (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const token = req.header('authorization')?.replace(/^Bearer /, '');
      if (!token) {
        authMiddleware(req, res, next);
        return;
      }
      const [id, tenantId] = token.split(':');
      req.user = { id, tenantId, role: 'user', method: 'token' } as express.Request['user'];
      next();
    },
  };
});
// Not used here, but the real auth module loads it and the client may not be generated.
vi.mock('../../lib/prisma.js', () => ({ prisma: {} }));

import { handleMerchantDashboardMetric } from '../../../../workers/src/handlers/merchant_dashboard_metric';
import { MERCHANT_DASHBOARD_METRIC_PATH } from '../contract.js';
import { createMerchantDashboardMetricRouter } from '../router.js';
import { fakeLogger, fakeMetrics, fakeRepository } from './fakes.js';

let server: Server;
let apiBase: string;
let repository = fakeRepository();
const traceIds: Array<string | undefined> = [];

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    traceIds.push(req.header('x-trace-id'));
    next();
  });
  app.use(MERCHANT_DASHBOARD_METRIC_PATH, (req, res, next) =>
    createMerchantDashboardMetricRouter({ repository, metrics: fakeMetrics(), log: fakeLogger() })(req, res, next),
  );
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  repository = fakeRepository();
  traceIds.length = 0;
});

const callEdge = (body: unknown, authorization?: string) =>
  handleMerchantDashboardMetric(
    new Request(`https://edge.test${MERCHANT_DASHBOARD_METRIC_PATH}`, {
      method: 'POST',
      headers: { 'cf-ray': 'ray-edge-1', ...(authorization ? { authorization } : {}) },
      body: JSON.stringify(body),
    }),
    { API_BASE_URL: apiBase },
    { log: () => {} },
  );

describe('edge worker to backend', () => {
  it('serves an action end to end for the principal named by the forwarded token', async () => {
    repository = fakeRepository({
      projects: [{ status: 'completed', totalAmount: '2.50000000', currency: 'XLM', merchantIsFreelancer: true }],
    });

    const response = await callEdge({ action: 'getSummary' }, 'Bearer user-7:tenant-7');

    expect(response.status).toBe(200);
    expect(response.headers.get('x-trace-id')).toBe('ray-edge-1');
    expect(await response.json()).toMatchObject({
      data: { status: 'ready', totalEarnings: [{ currency: 'XLM', amount: '2.50000000' }] },
    });
    expect(repository.findMerchant).toHaveBeenCalledWith('user-7', 'tenant-7');
    expect(traceIds).toEqual(['ray-edge-1']);
  });

  it('stops invalid input at the edge', async () => {
    const response = await callEdge({ action: 'getRevenueSeries', months: 50 }, 'Bearer user-7:tenant-7');

    expect(response.status).toBe(400);
    expect(traceIds).toEqual([]);
  });

  it('carries backend errors back in the shared envelope', async () => {
    repository = fakeRepository({ merchant: null });

    const response = await callEdge({ action: 'getSummary' }, 'Bearer user-7:tenant-7');

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: 'ERR_RESOURCE_NOT_FOUND', message: 'Merchant not found', status: 404 },
    });
  });

  it('lets the backend refuse a request without credentials', async () => {
    const response = await callEdge({ action: 'getSummary' });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: 'ERR_AUTH_UNAUTHENTICATED', message: 'Authentication required', status: 401 },
    });
  });
});
