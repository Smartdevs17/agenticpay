import express, { Router, type Request, type RequestHandler, type Response } from 'express';
import { createModuleLogger } from '../middleware/logger.js';
import { requireServiceToken } from '../middleware/serviceAuth.js';
import { payoutStalnessChecker } from '../services/payout-staleness-checks.js';

/**
 * Payout queue webhook (#1790).
 *
 *   POST /api/v1/payout-queue/events   edge service token, scope edge:payout-queue
 *
 * Admits payouts to the batch payout queue with the rules defined in the
 * no_std crate at contracts/batch_payout/payout_queue. TypeScript cannot link
 * that crate, so `checkPayout` and `comparePayouts` implement the same rules,
 * and the tests run the crate's shared cases (vectors.txt) against them: a rule
 * that changes on one side only fails a test. The time limits come from the
 * backend's existing staleness checker, so they are defined once here.
 *
 * Events:
 *   { "event": "payout.queued", "payout": {...} }       one payout
 *   { "event": "payout.batch",  "payouts": [{...}, ...] } up to MAX_BATCH payouts
 *
 * A payout carries `id`, `batchId`, `recipientId`, `createdAt` and
 * `scheduledFor` (unix seconds) and `amount` (integer in the asset's smallest
 * unit, as a decimal string or a safe integer).
 */

const log = createModuleLogger('payout-queue-webhook');

export const PAYOUT_QUEUE_SCOPE = 'edge:payout-queue';
export const MAX_BATCH = 500;
export const MAX_ID_BYTES = 128;

/** Same names and order as `Rejections::NAMES` in the crate, then two webhook-only codes. */
export const PAYOUT_REJECTION_CODES = [
  'invalid_id',
  'invalid_batch_id',
  'invalid_recipient',
  'invalid_amount',
  'created_in_future',
  'too_old',
  'scheduled_in_past',
  'scheduled_too_far',
  // TypeScript only: a time that is not a non-negative safe integer. The
  // crate's u64 fields cannot hold such a value.
  'invalid_time',
  // TypeScript only: the same payout id twice in one batch.
  'duplicate_id',
] as const;

export type PayoutRejectionCode = (typeof PAYOUT_REJECTION_CODES)[number];

export interface QueuedPayout {
  id: string;
  batchId: string;
  recipientId: string;
  createdAt: number;
  scheduledFor: number;
  amount: bigint;
}

export type PayoutCheck =
  | { ok: true; payout: QueuedPayout }
  | { ok: false; codes: PayoutRejectionCode[] };

function validId(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '' && Buffer.byteLength(v, 'utf8') <= MAX_ID_BYTES;
}

function readTime(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
}

function readAmount(v: unknown): bigint | undefined {
  if (typeof v === 'number') return Number.isSafeInteger(v) ? BigInt(v) : undefined;
  if (typeof v === 'string' && /^-?(0|[1-9][0-9]{0,38})$/.test(v)) return BigInt(v);
  return undefined;
}

/** Checks one payout at `now` (unix seconds), reporting every rule it breaks. */
export function checkPayout(input: unknown, now: number): PayoutCheck {
  const { maxPayoutAgeSeconds, maxFutureScheduleSeconds, clockSkewToleranceSeconds } =
    payoutStalnessChecker.getConfig();
  const raw = typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const codes = new Set<PayoutRejectionCode>();

  if (!validId(raw.id)) codes.add('invalid_id');
  if (!validId(raw.batchId)) codes.add('invalid_batch_id');
  if (!validId(raw.recipientId)) codes.add('invalid_recipient');
  const amount = readAmount(raw.amount);
  if (amount === undefined || amount <= 0n) codes.add('invalid_amount');

  const createdAt = readTime(raw.createdAt);
  const scheduledFor = readTime(raw.scheduledFor);
  if (createdAt === undefined || scheduledFor === undefined) {
    codes.add('invalid_time');
  }
  if (createdAt !== undefined) {
    if (createdAt > now + clockSkewToleranceSeconds) codes.add('created_in_future');
    if (now - createdAt > maxPayoutAgeSeconds) codes.add('too_old');
  }
  if (scheduledFor !== undefined) {
    if (scheduledFor + clockSkewToleranceSeconds < now) codes.add('scheduled_in_past');
    if (scheduledFor > now + maxFutureScheduleSeconds) codes.add('scheduled_too_far');
  }

  if (codes.size > 0) {
    return { ok: false, codes: PAYOUT_REJECTION_CODES.filter((c) => codes.has(c)) };
  }
  return {
    ok: true,
    payout: {
      id: raw.id as string,
      batchId: raw.batchId as string,
      recipientId: raw.recipientId as string,
      createdAt: createdAt as number,
      scheduledFor: scheduledFor as number,
      amount: amount as bigint,
    },
  };
}

/** Queue order: earliest schedule, then earliest creation, then id bytes. */
export function comparePayouts(a: QueuedPayout, b: QueuedPayout): number {
  return (
    a.scheduledFor - b.scheduledFor ||
    a.createdAt - b.createdAt ||
    Buffer.compare(Buffer.from(a.id, 'utf8'), Buffer.from(b.id, 'utf8'))
  );
}

export interface PayoutQueueMetrics {
  accepted: number;
  rejected: Partial<Record<PayoutRejectionCode, number>>;
  malformed: number;
}

export interface PayoutQueueWebhookOptions {
  /** Clock in milliseconds; defaults to Date.now. */
  now?: () => number;
  auth?: RequestHandler;
  /** Receives admitted payouts in queue order. */
  onAccepted?: (payouts: QueuedPayout[]) => void | Promise<void>;
}

interface Rejected {
  index: number;
  id?: string;
  codes: PayoutRejectionCode[];
}

export function createPayoutQueueWebhookRouter(options: PayoutQueueWebhookOptions = {}) {
  const now = options.now ?? Date.now;
  const metrics: PayoutQueueMetrics = { accepted: 0, rejected: {}, malformed: 0 };
  const router = Router();

  function malformed(res: Response, message: string) {
    metrics.malformed += 1;
    return res.status(400).json({ status: 'malformed', error: message });
  }

  router.post(
    '/events',
    options.auth ?? requireServiceToken(PAYOUT_QUEUE_SCOPE),
    express.json({ limit: '256kb' }),
    async (req: Request, res: Response) => {
      const body = req.body as unknown;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return malformed(res, 'body must be a JSON object');
      }
      const { event } = body as Record<string, unknown>;
      let items: unknown[];
      if (event === 'payout.queued') {
        items = [(body as Record<string, unknown>).payout];
      } else if (event === 'payout.batch') {
        const list = (body as Record<string, unknown>).payouts;
        if (!Array.isArray(list) || list.length === 0 || list.length > MAX_BATCH) {
          return malformed(res, `payouts must be an array of 1 to ${MAX_BATCH} payouts`);
        }
        items = list;
      } else {
        return malformed(res, 'event must be payout.queued or payout.batch');
      }

      const nowSeconds = Math.floor(now() / 1000);
      const accepted: QueuedPayout[] = [];
      const rejected: Rejected[] = [];
      const seen = new Set<string>();
      items.forEach((item, index) => {
        const result = checkPayout(item, nowSeconds);
        if (!result.ok) {
          const id = (item as Record<string, unknown> | null)?.id;
          rejected.push({ index, ...(validId(id) ? { id } : {}), codes: result.codes });
          return;
        }
        if (seen.has(result.payout.id)) {
          rejected.push({ index, id: result.payout.id, codes: ['duplicate_id'] });
          return;
        }
        seen.add(result.payout.id);
        accepted.push(result.payout);
      });
      accepted.sort(comparePayouts);

      metrics.accepted += accepted.length;
      for (const r of rejected) {
        for (const code of r.codes) metrics.rejected[code] = (metrics.rejected[code] ?? 0) + 1;
      }
      if (rejected.length > 0) {
        log.warn(
          { event, accepted: accepted.length, rejected: rejected.length, codes: rejected.flatMap((r) => r.codes) },
          'payouts refused by queue admission rules',
        );
      }

      if (accepted.length > 0 && options.onAccepted) {
        try {
          await options.onAccepted(accepted);
        } catch (error) {
          log.error({ err: error, accepted: accepted.length }, 'payout queue hand-off failed');
          return res.status(503).json({ status: 'unavailable', error: 'payout queue is unavailable' });
        }
      }

      const status = accepted.length === 0 ? 422 : 202;
      return res.status(status).json({
        status: accepted.length === 0 ? 'rejected' : rejected.length === 0 ? 'accepted' : 'partial',
        accepted: accepted.map((p) => ({ id: p.id, due: p.scheduledFor <= nowSeconds })),
        rejected,
      });
    },
  );

  return { router, metrics: (): PayoutQueueMetrics => structuredClone(metrics) };
}
