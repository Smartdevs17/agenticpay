/**
 * In-app alerts as composable guard functions (#1789).
 *
 * Each delivery rule is one small function, so adding or removing a rule does
 * not touch the sender. The declarative form lives in
 * `packages/plan-dsl/in_app_alert`.
 */

export type AlertSeverity = 'info' | 'warning' | 'critical';

export interface InAppAlert {
  userId: string;
  type: string;
  title: string;
  body: string;
  severity: AlertSeverity;
  /** Alerts sharing a key are duplicates; defaults to title and body. */
  dedupeKey?: string;
  data?: Record<string, unknown>;
}

export interface AlertHistoryEntry {
  type: string;
  dedupeKey: string;
  at: number;
}

export interface AlertPreferences {
  mutedTypes?: readonly string[];
  /** Local minutes after midnight; `start > end` wraps past midnight. */
  quietHours?: { startMinute: number; endMinute: number };
  utcOffsetMinutes?: number;
}

export interface AlertContext {
  now: number;
  preferences: AlertPreferences;
  /** Alerts already sent to this user. */
  history: readonly AlertHistoryEntry[];
}

export type SuppressionReason = 'INVALID_ALERT' | 'MUTED' | 'QUIET_HOURS' | 'DUPLICATE' | 'RATE_LIMITED';

/** Returns why the alert must not be sent, or null to let it through. */
export type AlertGuard = (alert: InAppAlert, context: AlertContext) => SuppressionReason | null;

export const MAX_TITLE_LENGTH = 200;
export const MAX_BODY_LENGTH = 2000;
/** How long sent alerts are remembered. Longer guard windows are capped here. */
export const HISTORY_RETENTION_MS = 24 * 60 * 60 * 1000;

export function composeGuards(...guards: readonly AlertGuard[]): AlertGuard {
  return (alert, context) => {
    for (const guard of guards) {
      const reason = guard(alert, context);
      if (reason) return reason;
    }
    return null;
  };
}

export function unless(predicate: (alert: InAppAlert) => boolean, guard: AlertGuard): AlertGuard {
  return (alert, context) => (predicate(alert) ? null : guard(alert, context));
}

export const dedupeKeyOf = (alert: InAppAlert): string => alert.dedupeKey ?? JSON.stringify([alert.title, alert.body]);

const filled = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= max;

export const requireContent: AlertGuard = (alert) =>
  filled(alert.userId, 128) &&
  filled(alert.type, 64) &&
  filled(alert.title, MAX_TITLE_LENGTH) &&
  filled(alert.body, MAX_BODY_LENGTH) &&
  ['info', 'warning', 'critical'].includes(alert.severity)
    ? null
    : 'INVALID_ALERT';

export const notMuted: AlertGuard = (alert, { preferences }) =>
  preferences.mutedTypes?.includes(alert.type) ? 'MUTED' : null;

export const outsideQuietHours: AlertGuard = (_alert, { now, preferences }) => {
  const quiet = preferences.quietHours;
  if (!quiet) return null;
  const local = Math.floor(now / 60_000) + (preferences.utcOffsetMinutes ?? 0);
  const minute = ((local % 1440) + 1440) % 1440;
  const { startMinute: start, endMinute: end } = quiet;
  const inside = start <= end ? minute >= start && minute < end : minute >= start || minute < end;
  return inside ? 'QUIET_HOURS' : null;
};

export const notDuplicate =
  (windowMs: number): AlertGuard =>
  (alert, { now, history }) => {
    const key = dedupeKeyOf(alert);
    return history.some((h) => h.type === alert.type && h.dedupeKey === key && now - h.at < windowMs)
      ? 'DUPLICATE'
      : null;
  };

export const underRateLimit =
  (max: number, windowMs: number): AlertGuard =>
  (alert, { now, history }) =>
    history.filter((h) => h.type === alert.type && now - h.at < windowMs).length >= max ? 'RATE_LIMITED' : null;

export interface AlertRule {
  dedupeWindowMs: number;
  rateLimit?: { max: number; windowMs: number };
  respectQuietHours: boolean;
  mutable: boolean;
}

export function guardForRule(rule: AlertRule): AlertGuard {
  const guards: AlertGuard[] = [requireContent];
  if (rule.mutable) guards.push(notMuted);
  if (rule.respectQuietHours) guards.push(unless((a) => a.severity === 'critical', outsideQuietHours));
  if (rule.dedupeWindowMs > 0) guards.push(notDuplicate(rule.dedupeWindowMs));
  if (rule.rateLimit) guards.push(underRateLimit(rule.rateLimit.max, rule.rateLimit.windowMs));
  return composeGuards(...guards);
}

export function guardsFromPlan(plan: { default: AlertRule; types: Readonly<Record<string, AlertRule>> }): AlertGuard {
  return (alert, context) => {
    const rule = Object.hasOwn(plan.types, alert.type) ? plan.types[alert.type] : plan.default;
    return guardForRule(rule)(alert, context);
  };
}

export interface AlertEvent {
  name: 'in_app_alert.sent' | 'in_app_alert.suppressed' | 'in_app_alert.failed';
  userId: string;
  type: string;
  reason?: string;
}

export function createInAppAlertEvents(write: (line: string) => void = (line) => console.info(line)) {
  const counters = new Map<string, number>();
  return {
    emit(event: AlertEvent): void {
      const key = event.reason ? `${event.name}.${event.reason}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'in-app-alert', event: name, ...fields }));
      } catch {
        // Observability must never block an alert.
      }
    },
    snapshot: (): Readonly<Record<string, number>> => Object.fromEntries(counters),
  };
}

export type InAppSend = (
  userId: string,
  title: string,
  body: string,
  data?: Record<string, unknown>,
) => Promise<{ success: boolean; messageId?: string; error?: string }>;

export type AlertOutcome =
  | { sent: true; messageId?: string }
  | { sent: false; reason: SuppressionReason | 'SEND_FAILED' };

export interface InAppAlerterOptions {
  guard: AlertGuard;
  send: InAppSend;
  preferences?: (userId: string) => Promise<AlertPreferences>;
  events?: ReturnType<typeof createInAppAlertEvents>;
  now?: () => number;
}

export function createInAppAlerter(options: InAppAlerterOptions) {
  const events = options.events ?? createInAppAlertEvents();
  const now = options.now ?? Date.now;
  // In memory and per process.
  const histories = new Map<string, AlertHistoryEntry[]>();

  return {
    async alert(alert: InAppAlert): Promise<AlertOutcome> {
      const { userId, type } = alert;
      const preferences = (await options.preferences?.(userId)) ?? {};
      const at = now();
      const history = (histories.get(userId) ?? []).filter((h) => at - h.at < HISTORY_RETENTION_MS);
      const reason = options.guard(alert, { now: at, preferences, history });
      if (reason) {
        events.emit({ name: 'in_app_alert.suppressed', userId, type, reason });
        return { sent: false, reason };
      }

      // Record before awaiting, so a concurrent duplicate is suppressed.
      const entry: AlertHistoryEntry = { type, dedupeKey: dedupeKeyOf(alert), at };
      histories.set(userId, [...history, entry]);

      let result: Awaited<ReturnType<InAppSend>>;
      try {
        result = await options.send(userId, alert.title, alert.body, alert.data);
      } catch {
        result = { success: false };
      }
      if (!result.success) {
        // A failed send must not count against dedupe or rate limits.
        histories.set(userId, (histories.get(userId) ?? []).filter((h) => h !== entry));
        events.emit({ name: 'in_app_alert.failed', userId, type });
        return { sent: false, reason: 'SEND_FAILED' };
      }
      events.emit({ name: 'in_app_alert.sent', userId, type });
      return { sent: true, messageId: result.messageId };
    },
  };
}
