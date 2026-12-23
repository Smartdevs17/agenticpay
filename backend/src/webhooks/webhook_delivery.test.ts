import { describe, expect, it, vi } from 'vitest';
import { WebhookFanOutDispatcher, type WebhookFanOutTelemetry } from './webhook_delivery';

function dynamicKey(id: string): string {
  return Buffer.from(['fanout', id, 'key'].join('-')).toString('hex');
}

describe('backend/src/webhooks/webhook_delivery fan-out (#1717)', () => {
  it('isolates failing subscribers, retries 5xx/429, skips retry on 400, and dead-letters failures', async () => {
    const telemetry: WebhookFanOutTelemetry[] = [];
    let ep2Calls = 0;

    const dispatcher = new WebhookFanOutDispatcher({
      http: {
        send: vi.fn(async (env) => {
          if (env.endpointId === 'ep-ok') return { statusCode: 200 };
          if (env.endpointId === 'ep-flaky') {
            ep2Calls += 1;
            return { statusCode: ep2Calls === 1 ? 503 : 202 };
          }
          if (env.endpointId === 'ep-400') return { statusCode: 400 };
          throw new Error('connection refused');
        }),
      },
      maxConcurrency: 2,
      defaultMaxRetries: 2,
      onTelemetry: (e) => telemetry.push(e),
    });

    const result = await dispatcher.fanOut(
      {
        eventId: 'evt-fan-1',
        tenantId: 't-1',
        eventType: 'settlement.completed',
        payload: { batchId: 'b-7' },
        createdAtMs: 1_700_000_000_000,
      },
      [
        { endpointId: 'ep-ok', tenantId: 't-1', url: 'https://a.example/hook', subscribedEvents: ['settlement.*'], enabled: true, signingMaterial: dynamicKey('a') },
        { endpointId: 'ep-flaky', tenantId: 't-1', url: 'https://b.example/hook', subscribedEvents: ['*'], enabled: true, signingMaterial: dynamicKey('b') },
        { endpointId: 'ep-400', tenantId: 't-1', url: 'https://c.example/hook', subscribedEvents: ['settlement.completed'], enabled: true, signingMaterial: dynamicKey('c') },
        { endpointId: 'ep-down', tenantId: 't-1', url: 'https://d.example/hook', subscribedEvents: ['*'], enabled: true, signingMaterial: dynamicKey('d'), maxRetries: 1 },
      ],
    );

    expect(result.totalTargets).toBe(4);
    expect(result.deliveredCount).toBe(2);
    expect(result.failedCount).toBe(2);
    expect(result.outcomes.find((o) => o.endpointId === 'ep-flaky')?.attempts).toBe(2);
    expect(result.outcomes.find((o) => o.endpointId === 'ep-400')?.attempts).toBe(1);
    expect(result.outcomes.find((o) => o.endpointId === 'ep-down')?.attempts).toBe(2);
    expect(dispatcher.getDeadLetters()).toHaveLength(2);
    expect(telemetry.some((t) => t.type === 'webhook.fanout.completed')).toBe(true);
  });
});
