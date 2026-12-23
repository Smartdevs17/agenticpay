/**
 * Wire contract for webhook delivery with human-in-the-loop review (#1760).
 *
 * The review gate itself is `backend/src/services/webhook_delivery`. The
 * backend compiles only its own `src/`, so its tests pin that the status list
 * there and here stay identical.
 */

export const WEBHOOK_DELIVERY_STATUSES = [
  'pending_review',
  'approved',
  'delivered',
  'failed',
  'rejected',
  'expired',
] as const;

export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

export type WebhookReviewDecision = 'approve' | 'reject';

export type WebhookHoldReason = 'event_type' | 'amount' | 'requested';

/** What a reviewer sees. The payload is included so the decision is informed. */
export interface WebhookDeliveryView {
  deliveryId: string;
  endpointId: string;
  eventType: string;
  payload: Record<string, unknown>;
  status: WebhookDeliveryStatus;
  holdReasons: WebhookHoldReason[];
  submittedBy: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
  reviewedBy?: string;
  reviewNote?: string;
  lastStatusCode?: number;
}

export interface WebhookReviewRequest {
  decision: WebhookReviewDecision;
  note?: string;
}

export const MAX_REVIEW_NOTE_LENGTH = 500;

/** Strict parser for a review request body; returns null when invalid. */
export function parseWebhookReviewRequest(value: unknown): WebhookReviewRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { decision, note, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  if (decision !== 'approve' && decision !== 'reject') return null;
  if (note === undefined) return { decision };
  if (typeof note !== 'string' || note.length > MAX_REVIEW_NOTE_LENGTH) return null;
  return { decision, note };
}
