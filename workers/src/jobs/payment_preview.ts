/**
 * Background worker job for payment preview HITL review escalation & expiry sweeps (#1722).
 */

import {
  PaymentPreviewHitlEngine,
  type PaymentPreviewRecord,
} from '../../../packages/plan-dsl/payment_preview';

export interface HitlReviewNotifier {
  notifyPendingReview(preview: PaymentPreviewRecord): Promise<void>;
  notifyExpiredPreview(preview: PaymentPreviewRecord): Promise<void>;
}

export interface PaymentPreviewJobReport {
  readonly scannedPending: number;
  readonly remindersSent: number;
  readonly expiredCount: number;
  readonly errors: readonly string[];
}

export async function runPaymentPreviewHitlSweep(
  engine: PaymentPreviewHitlEngine,
  notifier: HitlReviewNotifier,
  options: { nowMs?: number; reminderAfterMs?: number } = {},
): Promise<PaymentPreviewJobReport> {
  const nowMs = options.nowMs ?? Date.now();
  const reminderAfterMs = options.reminderAfterMs ?? 5 * 60 * 1000;
  const errors: string[] = [];

  const expired = engine.expireStalePreviews();
  for (const rec of expired) {
    try {
      await notifier.notifyExpiredPreview(rec);
    } catch (err) {
      errors.push(`expire_notify:${rec.previewId}:${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const pending = engine.listPending();
  let remindersSent = 0;
  for (const rec of pending) {
    if (nowMs - rec.createdAtMs >= reminderAfterMs) {
      try {
        await notifier.notifyPendingReview(rec);
        remindersSent += 1;
      } catch (err) {
        errors.push(`remind_notify:${rec.previewId}:${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return {
    scannedPending: pending.length,
    remindersSent,
    expiredCount: expired.length,
    errors,
  };
}
