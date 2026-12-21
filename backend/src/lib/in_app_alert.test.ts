import { describe, expect, it, vi } from 'vitest';
import { InAppAlertPlanError, parseInAppAlertPlan } from '../../../packages/plan-dsl/in_app_alert/index.js';
import {
  composeGuards,
  createInAppAlertEvents,
  createInAppAlerter,
  guardsFromPlan,
  outsideQuietHours,
  requireContent,
  type InAppAlert,
  type InAppSend,
} from './in_app_alert.js';

const PLAN = parseInAppAlertPlan(`
  # comment
  alert default dedupe=10m max=2/60m
  alert security.login quiet=off mute=off
`);
const ALERT: InAppAlert = { userId: 'u1', type: 'payment.received', title: 'Paid', body: 'ok', severity: 'info' };
const NOON = Date.UTC(2026, 0, 1, 12, 0);

function setup(send: InAppSend = async () => ({ success: true, messageId: 'm1' })) {
  const clock = { now: NOON };
  const spy = vi.fn(send);
  const events = createInAppAlertEvents(() => {});
  const alerter = createInAppAlerter({
    guard: guardsFromPlan(PLAN),
    send: spy,
    events,
    now: () => clock.now,
    preferences: async () => ({
      mutedTypes: ['payment.muted', 'security.login'],
      quietHours: { startMinute: 22 * 60, endMinute: 7 * 60 },
    }),
  });
  return { alerter, send: spy, events, clock };
}

describe('in-app alert guards', () => {
  it('returns the first reason', () => {
    const guard = composeGuards(requireContent, () => 'MUTED', () => 'DUPLICATE');
    const context = { now: NOON, preferences: {}, history: [] };
    expect(guard(ALERT, context)).toBe('MUTED');
    expect(guard({ ...ALERT, title: ' ' }, context)).toBe('INVALID_ALERT');
  });

  it('handles quiet hours that wrap midnight and a UTC offset', () => {
    const quietHours = { startMinute: 22 * 60, endMinute: 7 * 60 };
    const at = (utcOffsetMinutes: number) =>
      outsideQuietHours(ALERT, { now: NOON, history: [], preferences: { quietHours, utcOffsetMinutes } });
    expect(at(0)).toBeNull();
    expect(at(11 * 60)).toBe('QUIET_HOURS');
    expect(at(-6 * 60)).toBe('QUIET_HOURS');
  });

  it('sends, then suppresses duplicates and bursts', async () => {
    const { alerter, send, clock, events } = setup();
    expect(await alerter.alert(ALERT)).toEqual({ sent: true, messageId: 'm1' });
    expect(await alerter.alert(ALERT)).toEqual({ sent: false, reason: 'DUPLICATE' });
    await alerter.alert({ ...ALERT, body: 'two' });
    expect(await alerter.alert({ ...ALERT, body: 'three' })).toEqual({ sent: false, reason: 'RATE_LIMITED' });
    clock.now += 60 * 60_000;
    expect((await alerter.alert(ALERT)).sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(3);
    expect(events.snapshot()).toMatchObject({ 'in_app_alert.suppressed.DUPLICATE': 1 });
  });

  it('applies mute and quiet hours unless the type or severity is exempt', async () => {
    const { alerter, clock } = setup();
    expect(await alerter.alert({ ...ALERT, type: 'payment.muted' })).toEqual({ sent: false, reason: 'MUTED' });
    clock.now = Date.UTC(2026, 0, 1, 23, 0);
    expect(await alerter.alert(ALERT)).toEqual({ sent: false, reason: 'QUIET_HOURS' });
    expect((await alerter.alert({ ...ALERT, severity: 'critical' })).sent).toBe(true);
    expect((await alerter.alert({ ...ALERT, type: 'security.login' })).sent).toBe(true);
  });

  it('suppresses a concurrent duplicate and forgets a failed send', async () => {
    let fail = true;
    const { alerter } = setup(async () => {
      if (fail) throw new Error('down');
      return { success: true };
    });
    expect(await alerter.alert(ALERT)).toEqual({ sent: false, reason: 'SEND_FAILED' });
    fail = false;
    const outcomes = await Promise.all([alerter.alert(ALERT), alerter.alert(ALERT)]);
    expect(outcomes.filter((o) => o.sent)).toHaveLength(1);
  });
});

describe('in-app alert plan', () => {
  it.each([
    'alert',
    'notify default',
    'alert default dedupe=10',
    'alert default max=0/5m',
    'alert default quiet=maybe',
    'alert default quiet=on quiet=off',
    'alert a\nalert a',
  ])('rejects %j', (source) => {
    expect(() => parseInAppAlertPlan(source)).toThrow(InAppAlertPlanError);
  });

  it('reports the failing line', () => {
    expect(() => parseInAppAlertPlan('alert default\nbogus')).toThrow(/^line 2:/);
  });
});
