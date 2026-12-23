import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';

// Tests pick the principal with headers; without them the real authMiddleware decides.
vi.mock('../../middleware/auth.js', async (importActual) => {
  const { authMiddleware } = await importActual<typeof import('../../middleware/auth.js')>();
  return {
    authMiddleware: (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const id = req.header('x-test-user');
      if (!id) {
        authMiddleware(req, res, next);
        return;
      }
      req.user = { id, tenantId: req.header('x-test-tenant') ?? 'tenant-1', role: 'user', method: 'token' } as express.Request['user'];
      next();
    },
  };
});
// Not used here, but the real auth module loads it and the client may not be generated.
vi.mock('../../lib/prisma.js', () => ({ prisma: {} }));
vi.mock('../../services/auditService.js', () => ({
  auditService: { logAction: vi.fn().mockResolvedValue(undefined) },
}));

import { AccessTokenRevocationList } from '../../auth/access-token-revocation.js';
import { JwtService, setJwtServiceForTesting } from '../../auth/jwt.js';
import { errorHandler } from '../../middleware/errorHandler.js';
import { correlationMiddleware } from '../../middleware/logger.js';
import { redactForTenant } from '../../utils/logger.js';
import { MERCHANT_DASHBOARD_METRIC_PATH } from '../contract.js';
import { createBodyErrorHandler, createMerchantDashboardMetricRouter } from '../router.js';
import { fakeLogger, fakeMetrics, fakeRepository, type FakeData } from './fakes.js';

let server: Server;
let url: string;
let repository = fakeRepository();
const metrics = fakeMetrics();
const log = fakeLogger();

function useData(data: FakeData) {
  repository = fakeRepository(data);
}

beforeAll(async () => {
  const app = express();
  app.use(correlationMiddleware);
  app.use(express.json());
  // Delegate per request so each test can swap the repository.
  app.use(MERCHANT_DASHBOARD_METRIC_PATH, (req, res, next) =>
    createMerchantDashboardMetricRouter({ repository, metrics, log, now: () => new Date('2026-12-19T10:00:00Z') })(
      req,
      res,
      next,
    ),
  );
  app.use(MERCHANT_DASHBOARD_METRIC_PATH, createBodyErrorHandler({ metrics, log }));
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${MERCHANT_DASHBOARD_METRIC_PATH}`;
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  repository = fakeRepository();
  vi.clearAllMocks();
});

const post = (body: unknown, user: string | null = 'user-1', tenant = 'tenant-1', headers: Record<string, string> = {}) =>
  fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(user ? { 'x-test-user': user, 'x-test-tenant': tenant } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });

describe('merchant dashboard metric router', () => {
  it('serves the summary wrapped in data, uncached, with metrics and a log line', async () => {
    useData({ projects: [{ status: 'active', totalAmount: '4.00000000', currency: 'XLM', merchantIsFreelancer: true }] });

    const response = await post({ action: 'getSummary' });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      data: {
        status: 'ready',
        projects: { active: 1, completed: 0 },
        totalEarnings: [],
        pendingPayments: [{ currency: 'XLM', amount: '4.00000000' }],
        recentActivity: [],
      },
    });
    expect(metrics.increment).toHaveBeenCalledWith('merchant_dashboard_metric.requests', 1, {
      action: 'getSummary',
      outcome: 'ready',
    });
    expect(metrics.distribution).toHaveBeenCalledWith('merchant_dashboard_metric.duration_ms', expect.any(Number), {
      action: 'getSummary',
    });
    expect(log.info).toHaveBeenCalledWith(
      { action: 'getSummary', result: 'ready', durationMs: expect.any(Number) },
      'Merchant dashboard metric served',
    );
  });

  it('serves the revenue series with the default window', async () => {
    const response = await post({ action: 'getRevenueSeries' });
    const { data } = (await response.json()) as { data: { status: string; months: unknown[] } };

    expect(response.status).toBe(200);
    expect(data.status).toBe('ready');
    expect(data.months).toHaveLength(6);
  });

  it('returns wallet_not_linked as a normal result', async () => {
    useData({ merchant: { walletAddress: null, timeZone: 'UTC' } });

    const response = await post({ action: 'getSummary' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { status: 'wallet_not_linked' } });
    expect(metrics.increment).toHaveBeenCalledWith('merchant_dashboard_metric.requests', 1, {
      action: 'getSummary',
      outcome: 'wallet_not_linked',
    });
  });

  it.each([
    ['malformed JSON', 'application/json', '{"action":', 400, 'ERR_VALIDATION_FAILED', 'Request body must be JSON'],
    ['an unsupported charset', 'application/json; charset=latin1', '{}', 400, 'ERR_VALIDATION_FAILED', 'Request body must be JSON'],
    ['a body over the JSON parser limit', 'application/json', JSON.stringify({ pad: 'x'.repeat(150_000) }), 413, 'ERR_VALIDATION_FAILED', 'Request body is too large'],
  ])('answers %s in the error envelope, not the shared 500', async (_label, contentType, body, status, code, message) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': contentType, 'x-test-user': 'user-1' },
      body,
    });

    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: { code, message, status, requestId: response.headers.get('x-trace-id') },
    });
    expect(metrics.increment).toHaveBeenCalledWith('merchant_dashboard_metric.requests', 1, {
      action: 'unknown',
      outcome: 'invalid',
    });
    expect(log.warn).toHaveBeenCalledWith(
      { action: 'unknown', reason: expect.any(String) },
      'Unreadable merchant dashboard metric body',
    );
  });

  it('passes errors that are not client body errors on to the shared handler', () => {
    const handle = createBodyErrorHandler({ metrics, log });
    const next = vi.fn();
    const plain = new Error('boom');
    const unreadable = Object.assign(new Error('stream is not readable'), { type: 'stream.not.readable', status: 500, expose: false });

    handle(plain, {} as express.Request, {} as express.Response, next);
    handle(unreadable, {} as express.Request, {} as express.Response, next);

    expect(next.mock.calls).toEqual([[plain], [unreadable]]);
    expect(metrics.increment).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('rejects invalid input with the validation issues', async () => {
    const response = await post({ action: 'getRevenueSeries', months: 99 });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'ERR_VALIDATION_FAILED', status: 400, details: [{ path: 'months', message: expect.any(String) }] },
    });
    expect(repository.findMerchant).not.toHaveBeenCalled();
    expect(metrics.increment).toHaveBeenCalledWith('merchant_dashboard_metric.requests', 1, {
      action: 'unknown',
      outcome: 'invalid',
    });
    expect(log.warn).toHaveBeenCalledWith(
      { action: 'unknown', paths: ['months'], durationMs: expect.any(Number) },
      'Invalid merchant dashboard metric request',
    );
  });

  it('looks the user up within the authenticated tenant and 404s when absent', async () => {
    useData({ merchant: null });

    const response = await post({ action: 'getSummary' }, 'user-9', 'tenant-other', { 'x-trace-id': 'ray-404' });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: 'ERR_RESOURCE_NOT_FOUND', message: 'Merchant not found', status: 404, requestId: 'ray-404' },
    });
    expect(log.warn).toHaveBeenCalledWith({ action: 'getSummary', durationMs: expect.any(Number) }, 'Merchant not found in caller tenant');
    expect(repository.findMerchant).toHaveBeenCalledWith('user-9', 'tenant-other');
    expect(metrics.increment).toHaveBeenCalledWith('merchant_dashboard_metric.requests', 1, {
      action: 'getSummary',
      outcome: 'not_found',
    });
  });

  it('reports database failures as 500, even when the error carries a Prisma code', async () => {
    useData({});
    const failure = Object.assign(new Error('raw query failed'), { code: 'P2010' });
    repository.findInvolvedProjects.mockRejectedValueOnce(failure);

    const response = await post({ action: 'getSummary' });

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: { code: 'ERR_INTERNAL', message: 'Merchant dashboard metrics are unavailable', status: 500 },
    });
    const [fields, message] = log.error.mock.calls[0];
    expect(message).toBe('Merchant dashboard metric failed');
    // The app logger passes every log object through this redactor.
    expect(redactForTenant(fields)).toEqual({
      action: 'getSummary',
      durationMs: expect.any(Number),
      err: { name: 'Error', message: 'raw query failed', stack: expect.stringContaining('raw query failed') },
    });
  });

  it('logs and falls back to UTC for an invalid stored timezone', async () => {
    useData({ merchant: { walletAddress: '0xWallet', timeZone: 'Mars/Base' } });

    const response = await post({ action: 'getRevenueSeries', months: 1 });

    expect(await response.json()).toEqual({ data: { status: 'ready', timeZone: 'UTC', months: [{ month: '2026-12', revenue: [] }] } });
    expect(log.warn).toHaveBeenCalledWith(
      { action: 'getRevenueSeries', timeZone: 'Mars/Base' },
      'Invalid user timezone, using UTC',
    );
  });

  describe('with the real authMiddleware', () => {
    const secret = 'k'.repeat(40);
    const jwt = new JwtService({
      secret,
      revocationList: new AccessTokenRevocationList({ sharedStore: async () => null }),
    });
    const issue = (service: JwtService) => service.issue({ userId: 'user-1', tenantId: 'tenant-1' }).token;
    const postWithToken = (token?: string) =>
      post({ action: 'getSummary' }, null, undefined, token ? { authorization: `Bearer ${token}` } : {});

    beforeEach(() => setJwtServiceForTesting(jwt));
    afterAll(() => setJwtServiceForTesting(undefined));

    it('runs the action for the principal in a valid token', async () => {
      const response = await postWithToken(issue(jwt));

      expect(response.status).toBe(200);
      expect(repository.findMerchant).toHaveBeenCalledWith('user-1', 'tenant-1');
    });

    it.each([
      ['no credentials', 'AUTH_REQUIRED', 'Authentication required', async () => undefined],
      ['an expired token', 'TOKEN_EXPIRED', 'Access token has expired', async () => issue(new JwtService({ secret, now: () => new Date('2020-01-01') }))],
      ['a badly signed token', 'TOKEN_INVALID', 'Invalid access token', async () => issue(new JwtService({ secret: 'z'.repeat(40) }))],
      ['a revoked token', 'TOKEN_REVOKED', 'Invalid access token', async () => {
        const token = issue(jwt);
        await jwt.revoke(token);
        return token;
      }],
    ])('answers 401 in the error envelope for %s', async (_label, reason, message, getToken) => {
      const response = await postWithToken(await getToken());

      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        error: { code: 'ERR_AUTH_UNAUTHENTICATED', message, status: 401, requestId: response.headers.get('x-trace-id') },
      });
      expect(repository.findMerchant).not.toHaveBeenCalled();
      expect(metrics.increment).toHaveBeenCalledWith('merchant_dashboard_metric.requests', 1, {
        action: 'unknown',
        outcome: 'unauthenticated',
      });
      expect(log.warn).toHaveBeenCalledWith(
        { action: 'unknown', reason },
        'Unauthenticated merchant dashboard metric request',
      );
    });

    it('answers 500, not 401, when tokens cannot be checked', async () => {
      setJwtServiceForTesting({ verifyAsync: () => Promise.reject(new Error('store down')) } as unknown as JwtService);

      const response = await postWithToken(issue(jwt));

      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        error: { code: 'ERR_INTERNAL', message: 'Merchant dashboard metrics are unavailable', status: 500 },
      });
      expect(metrics.increment).toHaveBeenCalledWith('merchant_dashboard_metric.requests', 1, {
        action: 'unknown',
        outcome: 'error',
      });
      expect(log.error).toHaveBeenCalledWith(
        { action: 'unknown', err: expect.objectContaining({ message: 'Token verification unavailable' }) },
        'Merchant dashboard metric failed',
      );
    });
  });

  it('keeps wallets, amounts, user ids and tenant ids out of log fields and metric tags', async () => {
    const asCaller = (body: unknown) => post(body, 'user-secret', 'tenant-secret');

    useData({
      merchant: { walletAddress: '0xWallet', timeZone: 'Mars/Base' },
      projects: [{ status: 'completed', totalAmount: '8.00000000', currency: 'XLM', merchantIsFreelancer: true }],
    });
    await asCaller({ action: 'getSummary' });
    await asCaller({ action: 'getRevenueSeries', months: 1 });
    await asCaller({ action: 'getRevenueSeries', months: 99 });
    useData({ merchant: null });
    await asCaller({ action: 'getSummary' });

    expect(log.info).toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(3);
    const recorded = JSON.stringify([
      log.info.mock.calls,
      log.warn.mock.calls,
      log.error.mock.calls,
      metrics.increment.mock.calls,
      metrics.distribution.mock.calls,
    ]);
    expect(recorded).not.toMatch(/0xWallet|8\.0+|user-secret|tenant-secret/i);
  });
});
