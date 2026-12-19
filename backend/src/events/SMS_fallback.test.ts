import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SMS_FALLBACK_POLICY,
  SmsFallbackCoordinator,
  SmsFallbackError,
  createSmsFallbackEvents,
  type Clock,
} from './SMS_fallback.js';

function manualClock(startMs = 1_800_000_000_000) {
  let now = startMs;
  return {
    clock: { nowMs: () => now } as Clock,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe('SMS fallback coordinator', () => {
  it('moves from SMS through fallback channels on the injected clock', () => {
    const { clock, advance } = manualClock();
    const lines: string[] = [];
    const events = createSmsFallbackEvents((line) => lines.push(line));
    const coordinator = new SmsFallbackCoordinator({ clock, events });

    const started = coordinator.start('msg_1', '4242');
    expect(started).toMatchObject({
      channel: 'sms',
      attempt: 1,
      nextActionAtMs: 1_800_000_000_000 + DEFAULT_SMS_FALLBACK_POLICY.retryAfterMs,
    });
    expect(coordinator.dueActions()).toEqual([]);

    advance(30_000);
    expect(coordinator.dueActions()).toEqual([{ messageId: 'msg_1', channel: 'sms', attempt: 1 }]);

    const afterFirst = coordinator.recordFailure('msg_1');
    expect(afterFirst).toMatchObject({ channel: 'voice', attempt: 2 });
    advance(30_000);
    expect(coordinator.dueActions()).toEqual([{ messageId: 'msg_1', channel: 'voice', attempt: 2 }]);

    const afterSecond = coordinator.recordFailure('msg_1');
    expect(afterSecond).toMatchObject({ channel: 'email', attempt: 3, history: ['sms', 'voice', 'email'] });
    expect(coordinator.recordFailure('msg_1')).toMatchObject({ status: 'exhausted' });
    expect(coordinator.dueActions()).toEqual([]);
    expect(JSON.parse(lines[0])).toMatchObject({ event: 'sms_fallback.started', messageId: 'msg_1' });
    expect(events.snapshot()).toMatchObject({ 'sms_fallback.started': 1, 'sms_fallback.exhausted': 1 });
  });

  it('stops on delivery, expires stale messages and respects custom policies', () => {
    const { clock, advance } = manualClock();
    const coordinator = new SmsFallbackCoordinator({
      clock,
      policy: { fallbackChannels: ['push'], retryAfterMs: 1000, maxAttempts: 2, expiryMs: 5000 },
      events: createSmsFallbackEvents(() => {}),
    });

    coordinator.start('msg_2', '0001');
    expect(coordinator.markDelivered('msg_2')).toMatchObject({ status: 'delivered' });
    advance(60_000);
    expect(coordinator.dueActions()).toEqual([]);

    coordinator.start('msg_3', '0002');
    advance(5001);
    expect(coordinator.dueActions()).toEqual([]);
    expect(coordinator.get('msg_3')).toMatchObject({ status: 'expired' });

    coordinator.start('msg_4', '0003');
    advance(1000);
    expect(coordinator.recordFailure('msg_4')).toMatchObject({ channel: 'push', status: 'pending' });
    expect(coordinator.recordFailure('msg_4')).toMatchObject({ status: 'exhausted' });
  });

  it('rejects invalid clock, policy and inputs', () => {
    expect(() => new SmsFallbackCoordinator({ clock: undefined as unknown as Clock })).toThrow(SmsFallbackError);
    expect(() => new SmsFallbackCoordinator({
      clock: { nowMs: () => 0 },
      policy: { fallbackChannels: ['voice', 'voice'], retryAfterMs: 1, maxAttempts: 2, expiryMs: 10 },
    })).toThrow(/unique/);
    expect(() => new SmsFallbackCoordinator({
      clock: { nowMs: () => 0 },
      policy: { fallbackChannels: [], retryAfterMs: 1, maxAttempts: 2, expiryMs: 10 },
    })).toThrow(SmsFallbackError);

    const { clock } = manualClock();
    const coordinator = new SmsFallbackCoordinator({ clock, events: createSmsFallbackEvents(() => {}) });
    expect(() => coordinator.start('msg_5', '12')).toThrow(/4 digits/);
    coordinator.start('msg_5', '1234');
    expect(() => coordinator.start('msg_5', '1234')).toThrow(/already/);
    expect(() => coordinator.markDelivered('missing')).toThrow(SmsFallbackError);
  });
});
