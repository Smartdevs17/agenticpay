import { z } from 'zod';

/**
 * The quota snapshot wire format, version 1 (#1792).
 *
 * The route validates every snapshot against this schema before sending it,
 * and the developer portal validates what it receives
 * (developer-portal/app/quota_snapshot.ts). `quota_snapshot.v1.json` is an
 * example both sides' tests parse, so the two cannot drift silently.
 */

export const QUOTA_SNAPSHOT_VERSION = 1;
/** A window at or above this share of its limit is reported as `near_limit`. */
export const NEAR_LIMIT_RATIO = 0.8;

const count = z.number().int().nonnegative();
const isoTime = z.string().datetime({ offset: false });

export const QuotaWindowSchema = z
  .object({
    used: count,
    limit: z.number().int().positive(),
    remaining: count,
    resetsAt: isoTime,
  })
  .strict()
  .refine((w) => w.remaining === Math.max(0, w.limit - w.used), {
    message: 'remaining must equal limit - used, floored at 0',
  });

export const QuotaStatusSchema = z.enum(['ok', 'near_limit', 'exhausted']);

export const ProviderQuotaSchema = z
  .object({
    providerId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
    hourly: QuotaWindowSchema,
    daily: QuotaWindowSchema,
    burst: z
      .object({ remaining: count, limit: count })
      .strict()
      .refine((b) => b.remaining <= b.limit, { message: 'burst remaining exceeds its limit' }),
    status: QuotaStatusSchema,
  })
  .strict();

export const QuotaSnapshotSchema = z
  .object({
    version: z.literal(QUOTA_SNAPSHOT_VERSION),
    generatedAt: isoTime,
    providers: z.array(ProviderQuotaSchema),
    degraded: z.literal(true).optional(),
    unavailableProviders: z.array(z.string().min(1).max(64)).optional(),
  })
  .strict()
  .refine(
    (s) => s.providers.every((p, i) => i === 0 || s.providers[i - 1].providerId < p.providerId),
    { message: 'providers must be sorted by providerId without duplicates' },
  )
  .refine((s) => s.degraded === true || s.unavailableProviders === undefined, {
    message: 'unavailableProviders requires degraded to be true',
  });

export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;
export type QuotaStatus = z.infer<typeof QuotaStatusSchema>;
export type ProviderQuota = z.infer<typeof ProviderQuotaSchema>;
export type QuotaSnapshot = z.infer<typeof QuotaSnapshotSchema>;
