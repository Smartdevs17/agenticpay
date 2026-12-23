/**
 * Customer notification server actions (#1788).
 *
 * One typed action per escrow lifecycle event. Each action validates its
 * payload against the catalogue in contracts/escrow/customer_notification,
 * renders the copy there, and hands the notification to the dispatcher. Every
 * action resolves to a discriminated result instead of throwing, so callers
 * (chain listeners, route handlers, jobs) handle the same four outcomes:
 *
 *   sent       delivered on at least one channel
 *   duplicate  the same event for the same customer was already sent
 *   rejected   the customer id or payload is invalid; nothing was sent
 *   failed     every channel failed or the dispatcher threw; safe to retry
 *
 * Duplicates are detected by event occurrence (see `escrowNotificationKey`),
 * so a chain event replayed by a listener does not notify twice. A failed
 * send is not remembered, so a retry goes out.
 */

import { randomUUID } from 'node:crypto';
import {
  describeEscrowNotification,
  escrowNotificationKey,
  isEscrowNotificationType,
  parseEscrowNotification,
  type EscrowNotificationIssue,
  type EscrowNotificationPayloads,
  type EscrowNotificationType,
} from '../../../contracts/escrow/customer_notification/index.js';
import { createModuleLogger } from '../middleware/logger.js';
import type { Notification } from '../notifications/channel-interface.js';
import { notificationDispatcher } from '../notifications/dispatcher.js';

export const CUSTOMER_NOTIFICATION_EVENT_PREFIX = 'customer.';
const CUSTOMER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DEFAULT_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_REMEMBERED = 50_000;

export interface DispatchOutcome {
  success: boolean;
  deliveries: Array<{ channelId: string; success: boolean }>;
}

export type CustomerNotificationResult =
  | { status: 'sent'; notificationId: string; channels: string[] }
  | { status: 'duplicate'; notificationId: string }
  | { status: 'rejected'; issues: EscrowNotificationIssue[] }
  | { status: 'failed'; notificationId: string; reason: 'no_channel_delivered' | 'dispatch_error' };

export type CustomerNotificationEvent = {
  type: EscrowNotificationType;
  status: CustomerNotificationResult['status'];
};

export interface CustomerNotificationDeps {
  dispatch(notification: Notification): Promise<DispatchOutcome>;
  now?: () => Date;
  newId?: () => string;
  dedupeWindowMs?: number;
  maxRemembered?: number;
  /** Metrics hook. Receives the event type and outcome, never customer data. */
  observe?: (event: CustomerNotificationEvent) => void;
  /** Called with dispatcher errors; defaults to doing nothing. */
  onDispatchError?: (error: unknown, type: EscrowNotificationType) => void;
}

type Action<T extends EscrowNotificationType> = (
  customerId: string,
  payload: EscrowNotificationPayloads[T],
) => Promise<CustomerNotificationResult>;

export interface CustomerNotificationActions {
  escrowFunded: Action<'escrow.funded'>;
  milestoneReleased: Action<'milestone.released'>;
  escrowDisputed: Action<'escrow.disputed'>;
  disputeResolved: Action<'dispute.resolved'>;
  escrowRefunded: Action<'escrow.refunded'>;
  escrowExpiring: Action<'escrow.expiring'>;
  /** Untyped entry point for event sources that carry the type as data. */
  notify(customerId: unknown, type: unknown, payload: unknown): Promise<CustomerNotificationResult>;
}

export function createCustomerNotificationActions(deps: CustomerNotificationDeps): CustomerNotificationActions {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;
  const windowMs = deps.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
  const maxRemembered = deps.maxRemembered ?? DEFAULT_MAX_REMEMBERED;
  const observe = deps.observe ?? (() => undefined);

  // Key -> notification id and when it was sent (or started, while in flight).
  const sent = new Map<string, { notificationId: string; at: number; inFlight?: Promise<CustomerNotificationResult> }>();

  function forgetExpired(at: number): void {
    for (const [key, entry] of sent) {
      if (entry.inFlight) continue;
      if (at - entry.at < windowMs && sent.size <= maxRemembered) break;
      sent.delete(key);
    }
  }

  function finish(type: EscrowNotificationType, result: CustomerNotificationResult): CustomerNotificationResult {
    observe({ type, status: result.status });
    return result;
  }

  async function notify(customerId: unknown, type: unknown, payload: unknown): Promise<CustomerNotificationResult> {
    const parsed = parseEscrowNotification(type, payload);
    const issues = parsed.ok ? [] : [...parsed.issues];
    if (typeof customerId !== 'string' || !CUSTOMER_ID.test(customerId)) {
      issues.unshift({ field: 'customerId', message: 'must be 1-128 letters, digits, ".", "_", ":" or "-"' });
    }
    if (!parsed.ok || issues.length > 0) {
      if (isEscrowNotificationType(type)) observe({ type, status: 'rejected' });
      return { status: 'rejected', issues };
    }
    const notification = parsed.notification;
    const at = now().getTime();
    forgetExpired(at);

    const key = `${customerId as string}\u0000${escrowNotificationKey(notification)}`;
    const previous = sent.get(key);
    if (previous && (previous.inFlight || at - previous.at < windowMs)) {
      if (previous.inFlight) {
        // Two deliveries of one event racing: the second waits for the first.
        const first = await previous.inFlight;
        if (first.status === 'sent') return finish(notification.type, { status: 'duplicate', notificationId: first.notificationId });
        return notify(customerId, type, payload);
      }
      return finish(notification.type, { status: 'duplicate', notificationId: previous.notificationId });
    }

    const notificationId = newId();
    const content = describeEscrowNotification(notification);
    const message: Notification = {
      id: notificationId,
      userId: customerId as string,
      eventType: `${CUSTOMER_NOTIFICATION_EVENT_PREFIX}${notification.type}`,
      title: content.title,
      body: content.body,
      data: content.data,
      priority: content.priority,
      createdAt: new Date(at),
    };

    const attempt = (async (): Promise<CustomerNotificationResult> => {
      try {
        const outcome = await deps.dispatch(message);
        const channels = outcome.deliveries.filter((d) => d.success).map((d) => d.channelId);
        if (!outcome.success || channels.length === 0) {
          return { status: 'failed', notificationId, reason: 'no_channel_delivered' };
        }
        return { status: 'sent', notificationId, channels };
      } catch (error) {
        deps.onDispatchError?.(error, notification.type);
        return { status: 'failed', notificationId, reason: 'dispatch_error' };
      }
    })();

    sent.set(key, { notificationId, at, inFlight: attempt });
    const result = await attempt;
    if (result.status === 'sent') {
      sent.delete(key); // re-insert so iteration order stays oldest-first
      sent.set(key, { notificationId, at });
    } else {
      sent.delete(key);
    }
    return finish(notification.type, result);
  }

  const typed =
    <T extends EscrowNotificationType>(type: T): Action<T> =>
    (customerId, payload) =>
      notify(customerId, type, payload);

  return {
    escrowFunded: typed('escrow.funded'),
    milestoneReleased: typed('milestone.released'),
    escrowDisputed: typed('escrow.disputed'),
    disputeResolved: typed('dispute.resolved'),
    escrowRefunded: typed('escrow.refunded'),
    escrowExpiring: typed('escrow.expiring'),
    notify,
  };
}

const log = createModuleLogger('customer-notification');

/** Actions wired to the notification dispatcher and the module logger. */
export const customerNotificationActions = createCustomerNotificationActions({
  dispatch: (notification) => notificationDispatcher.dispatch(notification),
  observe: (event) => log.info(event, 'customer notification'),
  onDispatchError: (error, type) => log.error({ err: error, type }, 'customer notification dispatch failed'),
});
