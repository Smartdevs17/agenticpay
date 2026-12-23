import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type RequestHandler } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { QuotaService, type QuotaConfig, type QuotaUsage } from '../../../services/quota.js';
import {
  buildQuotaSnapshot,
  createQuotaSnapshotRouter,
  QuotaSnapshotSchema,
  type QuotaSnapshotSource,
} from '../index.js';

const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const fixture = JSON.parse(readFileSync(new URL('../quota_snapshot.v1.json', import.meta.url), 'utf8'));

function source(entries: Record<string, { config: QuotaConfig; usage: Partial<QuotaUsage> }>): QuotaSnapshotSource {
  return {
    listProviders: () => Object.keys(entries),
    getQuotaConfig: (id) => entries[id]?.config,
    getUsage: (id) =>
      entries[id] && {
        providerId: id,
        hourlyCount: 0,
        dailyCount: 0,
        lastResetHour: NOW - HOUR / 2,
        lastResetDay: NOW - HOUR / 2,
        burstRemaining: entries[id].config.burstLimit,
        ...entries[id].usage,
      },
  };
}

const fixtureSource = source({
  stripe: { config: { maxRequestsPerHour: 1000, maxRequestsPerDay: 20000, burstLimit: 50 }, usage: { hourlyCount: 10, dailyCount: 10, burstRemaining: 48 } },
  stellar: { config: { maxRequestsPerHour: 500, maxRequestsPerDay: 10000, burstLimit: 25 }, usage: { hourlyCount: 420, dailyCount: 5000 } },
  solana: { config: { maxRequestsPerHour: 300, maxRequestsPerDay: 7200, burstLimit: 10 }, usage: { hourlyCount: 300, dailyCount: 4000, burstRemaining: 0 } },
});

describe('quota snapshot (#1792)', () => {
  it('builds the committed v1 example exactly, and it passes the schema', () => {
    const snapshot = buildQuotaSnapshot(fixtureSource, NOW);
    expect(snapshot).toEqual(fixture);
    expect(QuotaSnapshotSchema.safeParse(fixture).success).toBe(true);
  });

  it('reports elapsed windows as reset without touching the service', () => {
    const usage = { hourlyCount: 999, dailyCount: 999, burstRemaining: 0, lastResetHour: NOW - 2 * HOUR, lastResetDay: NOW - 2 * HOUR };
    const src = source({ stripe: { config: { maxRequestsPerHour: 1000, maxRequestsPerDay: 20000, burstLimit: 50 }, usage } });
    const [p] = buildQuotaSnapshot(src, NOW).providers;
    expect(p.hourly).toEqual({ used: 0, limit: 1000, remaining: 1000, resetsAt: new Date(NOW + HOUR).toISOString() });
    expect(p.daily.used).toBe(999); // the day has not passed
    expect(p.burst).toEqual({ remaining: 50, limit: 50 });
    expect(src.getUsage('stripe')?.hourlyCount).toBe(999);
  });

  it('floors remaining at zero when usage overshoots the limit', () => {
    const src = source({ x: { config: { maxRequestsPerHour: 10, maxRequestsPerDay: 100, burstLimit: 1 }, usage: { hourlyCount: 15 } } });
    const snapshot = buildQuotaSnapshot(src, NOW);
    expect(snapshot.providers[0].hourly).toMatchObject({ used: 15, remaining: 0 });
    expect(snapshot.providers[0].status).toBe('exhausted');
    expect(QuotaSnapshotSchema.safeParse(snapshot).success).toBe(true);
  });

  it('works against the real QuotaService', () => {
    const service = new QuotaService();
    service.recordRequest('stellar', true);
    const snapshot = buildQuotaSnapshot(service, Date.now());
    expect(snapshot.providers.map((p) => p.providerId)).toEqual(['solana', 'stellar', 'stripe']);
    expect(snapshot.providers[1]).toMatchObject({ hourly: { used: 1 }, burst: { remaining: 24, limit: 25 }, status: 'ok' });
    expect(QuotaSnapshotSchema.safeParse(snapshot).success).toBe(true);
  });

  it('keeps available providers when an individual provider cannot be read', () => {
    const partialSource: QuotaSnapshotSource = {
      ...fixtureSource,
      getUsage: (providerId) => {
        if (providerId === 'stellar') throw new Error('provider unavailable');
        return fixtureSource.getUsage(providerId);
      },
    };
    const snapshot = buildQuotaSnapshot(partialSource, NOW);

    expect(snapshot.providers.map((p) => p.providerId)).toEqual(['solana', 'stripe']);
    expect(snapshot).toMatchObject({ degraded: true, unavailableProviders: ['stellar'] });
    expect(QuotaSnapshotSchema.safeParse(snapshot).success).toBe(true);
  });

  it('refuses documents that break the contract', () => {
    const broken = [
      { ...fixture, version: 2 },
      { ...fixture, extra: true },
      { ...fixture, providers: [...fixture.providers].reverse() },
      { ...fixture, providers: [{ ...fixture.providers[0], hourly: { ...fixture.providers[0].hourly, remaining: 5 } }] },
      { ...fixture, providers: [{ ...fixture.providers[0], burst: { remaining: 11, limit: 10 } }] },
      { ...fixture, generatedAt: '2026-12-19T11:00:00+01:00' },
    ];
    for (const doc of broken) expect(QuotaSnapshotSchema.safeParse(doc).success).toBe(false);
  });
});

describe('GET /api/v1/quota/snapshot', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());
  const allow: RequestHandler = (_req, _res, next) => next();

  async function get(src: QuotaSnapshotSource) {
    const app = express();
    app.use('/api/v1/quota/snapshot', createQuotaSnapshotRouter({ source: src, now: () => NOW, auth: allow }));
    server = app.listen(0);
    await new Promise((resolve) => server!.once('listening', resolve));
    return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/quota/snapshot`);
  }

  it('serves the validated snapshot, uncached', async () => {
    const res = await get(fixtureSource);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual(fixture);
  });

  it('omits provider data that fails the schema and reports degradation', async () => {
    const bad = source({ BAD: { config: { maxRequestsPerHour: 10, maxRequestsPerDay: 10, burstLimit: 1 }, usage: {} } });
    const res = await get(bad);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ providers: [], degraded: true, unavailableProviders: ['BAD'] });
  });

  it('answers 500 when the source throws', async () => {
    const res = await get({ ...fixtureSource, listProviders: () => { throw new Error('boom'); } });
    expect(res.status).toBe(500);
  });

  it('serves a validated partial snapshot when one provider is unavailable', async () => {
    const partialSource: QuotaSnapshotSource = {
      ...fixtureSource,
      getQuotaConfig: (providerId) => {
        if (providerId === 'stellar') throw new Error('provider unavailable');
        return fixtureSource.getQuotaConfig(providerId);
      },
    };
    const res = await get(partialSource);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ degraded: true, unavailableProviders: ['stellar'] });
  });
});
