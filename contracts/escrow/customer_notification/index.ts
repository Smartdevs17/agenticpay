/**
 * Customer notifications for escrow lifecycle events (#1788).
 *
 * The one place that knows which escrow events a customer hears about, what
 * each event must carry, and how it reads. The backend's typed server actions
 * (backend/src/services/customer_notification.ts) validate with
 * `parseEscrowNotification` and render with `describeEscrowNotification`;
 * nothing else builds escrow notification copy.
 *
 * Pure functions only: no I/O, no clock, no randomness.
 */

export const ESCROW_NOTIFICATION_TYPES = [
  'escrow.funded',
  'milestone.released',
  'escrow.disputed',
  'dispute.resolved',
  'escrow.refunded',
  'escrow.expiring',
] as const;

export type EscrowNotificationType = (typeof ESCROW_NOTIFICATION_TYPES)[number];

export interface EscrowAmount {
  /** Decimal string with at most 7 fractional digits (Stellar precision). */
  amount: string;
  /** Asset code, 1 to 12 upper-case letters or digits. */
  asset: string;
}

export interface EscrowNotificationPayloads {
  'escrow.funded': { escrowId: string } & EscrowAmount;
  'milestone.released': { escrowId: string; milestoneId: string } & EscrowAmount;
  'escrow.disputed': { escrowId: string; disputeId: string };
  'dispute.resolved': { escrowId: string; disputeId: string; outcome: DisputeOutcome };
  'escrow.refunded': { escrowId: string } & EscrowAmount;
  'escrow.expiring': { escrowId: string; expiresAt: string };
}

export const DISPUTE_OUTCOMES = ['released', 'refunded', 'split'] as const;
export type DisputeOutcome = (typeof DISPUTE_OUTCOMES)[number];

export type EscrowNotification = {
  [T in EscrowNotificationType]: { type: T; payload: EscrowNotificationPayloads[T] };
}[EscrowNotificationType];

export type EscrowNotificationPriority = 'normal' | 'high' | 'urgent';

export interface EscrowNotificationContent {
  title: string;
  body: string;
  priority: EscrowNotificationPriority;
  /** Structured fields for channels that render their own layout. */
  data: Record<string, string>;
}

export interface EscrowNotificationIssue {
  field: string;
  message: string;
}

export type ParseResult =
  | { ok: true; notification: EscrowNotification }
  | { ok: false; issues: EscrowNotificationIssue[] };

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,30})(\.[0-9]{1,7})?$/;
const ASSET = /^[A-Z0-9]{1,12}$/;

export function isEscrowNotificationType(value: unknown): value is EscrowNotificationType {
  return (ESCROW_NOTIFICATION_TYPES as readonly unknown[]).includes(value);
}

type FieldRule = (value: unknown) => string | undefined;

const idRule: FieldRule = (v) =>
  typeof v === 'string' && ID.test(v) ? undefined : 'must be 1-128 letters, digits, ".", "_", ":" or "-"';
const amountRule: FieldRule = (v) =>
  typeof v === 'string' && AMOUNT.test(v) && /[1-9]/.test(v)
    ? undefined
    : 'must be a positive decimal string with at most 7 fractional digits';
const assetRule: FieldRule = (v) =>
  typeof v === 'string' && ASSET.test(v) ? undefined : 'must be 1-12 upper-case letters or digits';
const outcomeRule: FieldRule = (v) =>
  (DISPUTE_OUTCOMES as readonly unknown[]).includes(v) ? undefined : `must be one of ${DISPUTE_OUTCOMES.join(', ')}`;
const timeRule: FieldRule = (v) =>
  typeof v === 'string' && Number.isFinite(Date.parse(v)) ? undefined : 'must be an ISO-8601 time';

const RULES: { [T in EscrowNotificationType]: Record<keyof EscrowNotificationPayloads[T], FieldRule> } = {
  'escrow.funded': { escrowId: idRule, amount: amountRule, asset: assetRule },
  'milestone.released': { escrowId: idRule, milestoneId: idRule, amount: amountRule, asset: assetRule },
  'escrow.disputed': { escrowId: idRule, disputeId: idRule },
  'dispute.resolved': { escrowId: idRule, disputeId: idRule, outcome: outcomeRule },
  'escrow.refunded': { escrowId: idRule, amount: amountRule, asset: assetRule },
  'escrow.expiring': { escrowId: idRule, expiresAt: timeRule },
};

/**
 * Checks an event type and payload. Unknown payload fields are rejected so a
 * typo in a producer surfaces here rather than as a silently missing value.
 */
export function parseEscrowNotification(type: unknown, payload: unknown): ParseResult {
  if (!isEscrowNotificationType(type)) {
    return { ok: false, issues: [{ field: 'type', message: 'is not a known escrow notification type' }] };
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { ok: false, issues: [{ field: 'payload', message: 'must be an object' }] };
  }
  const rules = RULES[type] as Record<string, FieldRule>;
  const raw = payload as Record<string, unknown>;
  const issues: EscrowNotificationIssue[] = [];
  for (const [field, rule] of Object.entries(rules)) {
    const problem = raw[field] === undefined ? 'is required' : rule(raw[field]);
    if (problem) issues.push({ field, message: problem });
  }
  for (const field of Object.keys(raw)) {
    if (!(field in rules)) issues.push({ field, message: 'is not a field of this event' });
  }
  if (issues.length > 0) return { ok: false, issues };
  const clean: Record<string, string> = {};
  for (const field of Object.keys(rules)) clean[field] = raw[field] as string;
  // One instant, one spelling: keeps dedupe keys stable across producers.
  if (clean.expiresAt !== undefined) clean.expiresAt = new Date(clean.expiresAt).toISOString();
  return { ok: true, notification: { type, payload: clean } as EscrowNotification };
}

/**
 * Identifies one occurrence of an event, so a chain event delivered twice
 * becomes one notification.
 */
export function escrowNotificationKey(n: EscrowNotification): string {
  switch (n.type) {
    case 'milestone.released':
      return `${n.type}:${n.payload.escrowId}:${n.payload.milestoneId}`;
    case 'escrow.disputed':
    case 'dispute.resolved':
      return `${n.type}:${n.payload.escrowId}:${n.payload.disputeId}`;
    case 'escrow.expiring':
      return `${n.type}:${n.payload.escrowId}:${n.payload.expiresAt}`;
    default:
      return `${n.type}:${n.payload.escrowId}`;
  }
}

const OUTCOME_TEXT: Record<DisputeOutcome, string> = {
  released: 'The funds were released to the provider.',
  refunded: 'The funds were refunded to you.',
  split: 'The funds were split between you and the provider.',
};

/** Customer-facing copy for an event. */
export function describeEscrowNotification(n: EscrowNotification): EscrowNotificationContent {
  switch (n.type) {
    case 'escrow.funded':
      return {
        title: 'Escrow funded',
        body: `${n.payload.amount} ${n.payload.asset} is now held in escrow ${n.payload.escrowId}.`,
        priority: 'normal',
        data: { ...n.payload },
      };
    case 'milestone.released':
      return {
        title: 'Milestone payment released',
        body: `${n.payload.amount} ${n.payload.asset} was released for milestone ${n.payload.milestoneId} of escrow ${n.payload.escrowId}.`,
        priority: 'normal',
        data: { ...n.payload },
      };
    case 'escrow.disputed':
      return {
        title: 'Escrow disputed',
        body: `Escrow ${n.payload.escrowId} is on hold while dispute ${n.payload.disputeId} is reviewed.`,
        priority: 'high',
        data: { ...n.payload },
      };
    case 'dispute.resolved':
      return {
        title: 'Dispute resolved',
        body: `Dispute ${n.payload.disputeId} on escrow ${n.payload.escrowId} is closed. ${OUTCOME_TEXT[n.payload.outcome]}`,
        priority: 'high',
        data: { ...n.payload },
      };
    case 'escrow.refunded':
      return {
        title: 'Escrow refunded',
        body: `${n.payload.amount} ${n.payload.asset} from escrow ${n.payload.escrowId} was refunded to you.`,
        priority: 'normal',
        data: { ...n.payload },
      };
    case 'escrow.expiring':
      return {
        title: 'Escrow expiring soon',
        body: `Escrow ${n.payload.escrowId} expires at ${n.payload.expiresAt}. Release or extend it before then.`,
        priority: 'urgent',
        data: { ...n.payload },
      };
  }
}
