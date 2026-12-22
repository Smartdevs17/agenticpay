import { describe, expect, it, vi } from 'vitest';
import {
  InAppAlertService,
  type AlertTelemetryEvent,
  type InAppAlert,
  type PrimaryAlertTransport,
} from './index';

describe('InAppAlertService graceful degradation (#1724)', () => {
  it('publishes, deduplicates, sorts by severity, and expires alerts cleanly', async () => {
    let now = 1_000_000;
    const stored: InAppAlert[] = [];
    const primary: PrimaryAlertTransport = {
      publish: vi.fn(async (a) => {
        stored.push(a);
      }),
      listActive: vi.fn(async (tenantId) => stored.filter((a) => a.tenantId === tenantId)),
      updateStatus: vi.fn(async (tenantId, alertId, status) => {
        const hit = stored.find((a) => a.tenantId === tenantId && a.id === alertId);
        if (hit) hit.status = status;
      }),
    };

    const svc = new InAppAlertService({ primary, clock: () => now });
    const first = await svc.publish({
      tenantId: 'tenant-1',
      severity: 'info',
      title: 'Settlement ready',
      message: 'Batch 42 completed',
      dedupeKey: 'batch-42',
      ttlMs: 5_000,
    });
    expect(first.deduplicated).toBe(false);
    expect(first.mode).toBe('live');

    const dup = await svc.publish({
      tenantId: 'tenant-1',
      severity: 'info',
      title: 'Settlement ready',
      message: 'Batch 42 completed',
      dedupeKey: 'batch-42',
    });
    expect(dup.deduplicated).toBe(true);
    expect(primary.publish).toHaveBeenCalledTimes(1);

    await svc.publish({
      tenantId: 'tenant-1',
      severity: 'critical',
      title: 'Webhook circuit open',
      message: 'Endpoint returning 503',
      actionUrl: '/settings/webhooks',
    });

    const feed = await svc.listActive('tenant-1');
    expect(feed.mode).toBe('live');
    expect(feed.alerts.map((a) => a.severity)).toEqual(['critical', 'info']);

    // Advance past TTL of info alert
    now += 6_000;
    const afterTtl = await svc.listActive('tenant-1');
    expect(afterTtl.alerts).toHaveLength(1);
    expect(afterTtl.alerts[0].severity).toBe('critical');
  });

  it('degrades gracefully to fallback cache when primary fails and recovers after cooldown', async () => {
    let now = 10_000;
    let shouldFail = true;
    const events: AlertTelemetryEvent[] = [];
    const primary: PrimaryAlertTransport = {
      publish: vi.fn(async () => {
        if (shouldFail) throw new Error('redis cluster unreachable');
      }),
      listActive: vi.fn(async () => {
        if (shouldFail) throw new Error('redis cluster unreachable');
        return [];
      }),
      updateStatus: vi.fn(async () => {
        if (shouldFail) throw new Error('redis cluster unreachable');
      }),
    };

    const svc = new InAppAlertService({
      primary,
      failureThreshold: 2,
      cooldownMs: 5_000,
      clock: () => now,
      onEvent: (ev) => events.push(ev),
    });

    // Failure 1 -> degraded_cache
    const r1 = await svc.publish({
      tenantId: 't1',
      severity: 'critical',
      title: 'Hot wallet low',
      message: 'Reserve below 20 XLM',
    });
    expect(r1.mode).toBe('degraded_cache');
    expect(r1.alert.source).toBe('fallback');

    // Failure 2 -> trips into fallback_only
    const feed1 = await svc.listActive('t1');
    expect(feed1.mode).toBe('fallback_only');
    expect(feed1.degradedReason).toContain('redis cluster unreachable');
    expect(feed1.alerts).toHaveLength(1);

    // During cooldown, primary is NOT called again (circuit open)
    const callsBeforeCooldown = (primary.listActive as ReturnType<typeof vi.fn>).mock.calls.length;
    const feedDuringCooldown = await svc.listActive('t1');
    expect(feedDuringCooldown.mode).toBe('fallback_only');
    expect((primary.listActive as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      callsBeforeCooldown
    );

    // After cooldown with healthy primary -> recovers to live & retains unsynced fallback alert
    shouldFail = false;
    now += 6_000;
    const recovered = await svc.listActive('t1');
    expect(recovered.mode).toBe('live');
    expect(recovered.alerts).toHaveLength(1);
    expect(svc.getMetrics().recoveries).toBe(1);
    expect(events.some((e) => e.type === 'transport_recovered')).toBe(true);
  });

  it('evicts lowest-severity oldest alerts first when tenant buffer is full and rejects unsafe actionUrl', async () => {
    let now = 1_000;
    const svc = new InAppAlertService({ maxAlertsPerTenant: 2, clock: () => ++now });

    await expect(
      svc.publish({
        tenantId: 't2',
        severity: 'info',
        title: 'Bad link',
        message: 'Unsafe scheme',
        actionUrl: 'javascript:alert(1)',
      })
    ).rejects.toThrow(RangeError);

    await svc.publish({ tenantId: 't2', severity: 'info', title: 'Info 1', message: 'm1' });
    await svc.publish({ tenantId: 't2', severity: 'critical', title: 'Crit 1', message: 'm2' });
    await svc.publish({ tenantId: 't2', severity: 'warning', title: 'Warn 1', message: 'm3' });

    const feed = await svc.listActive('t2');
    expect(feed.alerts.map((a) => a.title)).toEqual(['Crit 1', 'Warn 1']);
    expect(svc.getMetrics().evicted).toBe(1);
  });
});
