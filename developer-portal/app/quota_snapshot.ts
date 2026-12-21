/**
 * Provider quota snapshot for the developer portal (#1792).
 *
 * The backend serves `GET /api/v1/quota/snapshot` (backend/src/routes/
 * quota_snapshot). Everything that comes back is parsed here, once, into a
 * typed `QuotaSnapshot`; the rest of the portal never touches the raw JSON.
 * Failures come back as values with a stable error code, the same contract
 * as the portal's server actions, so callers branch on `ok`.
 *
 * Parsing is forward-compatible within version 1: unknown fields are dropped,
 * and every field the portal reads is checked. A different `version` is
 * refused rather than guessed at.
 */
import { z } from 'zod';

export const QUOTA_SNAPSHOT_PATH = '/api/v1/quota/snapshot';
export const QUOTA_SNAPSHOT_VERSION = 1;
const SERVICE_TOKEN_HEADER = 'x-service-token';

const count = z.number().int().nonnegative();
const isoTime = z.string().datetime({ offset: false });

const quotaWindow = z
  .object({ used: count, limit: z.number().int().positive(), remaining: count, resetsAt: isoTime })
  .refine((w) => w.remaining === Math.max(0, w.limit - w.used), { message: 'remaining must equal limit - used' });

const providerQuota = z.object({
  providerId: z.string().min(1).max(64),
  hourly: quotaWindow,
  daily: quotaWindow,
  burst: z.object({ remaining: count, limit: count }).refine((b) => b.remaining <= b.limit, {
    message: 'burst remaining exceeds its limit',
  }),
  status: z.enum(['ok', 'near_limit', 'exhausted']),
});

export const quotaSnapshotSchema = z.object({
  version: z.literal(QUOTA_SNAPSHOT_VERSION),
  generatedAt: isoTime,
  providers: z.array(providerQuota),
  degraded: z.literal(true).optional(),
  unavailableProviders: z.array(z.string().min(1).max(64)).optional(),
}).refine((snapshot) => snapshot.degraded === true || snapshot.unavailableProviders === undefined, {
  message: 'unavailableProviders requires degraded to be true',
});

export type QuotaSnapshot = z.infer<typeof quotaSnapshotSchema>;
export type ProviderQuota = QuotaSnapshot['providers'][number];
export type QuotaStatus = ProviderQuota['status'];

export type QuotaSnapshotErrorCode = 'INVALID_RESPONSE' | 'UNSUPPORTED_VERSION' | 'UPSTREAM_ERROR' | 'NETWORK_ERROR';

export type QuotaSnapshotResult =
  | { ok: true; data: QuotaSnapshot; stale?: true }
  | { ok: false; error: QuotaSnapshotErrorCode; message: string };

/** Parses untrusted JSON into a snapshot. Never throws. */
export function parseQuotaSnapshot(json: unknown): QuotaSnapshotResult {
  if (
    typeof json === 'object' &&
    json !== null &&
    'version' in json &&
    (json as { version: unknown }).version !== QUOTA_SNAPSHOT_VERSION
  ) {
    return {
      ok: false,
      error: 'UNSUPPORTED_VERSION',
      message: `quota snapshot version ${String((json as { version: unknown }).version)} is not supported`,
    };
  }
  const parsed = quotaSnapshotSchema.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      error: 'INVALID_RESPONSE',
      message: `quota snapshot is malformed at ${first?.path.join('.') || '(root)'}: ${first?.message ?? 'invalid'}`,
    };
  }
  return { ok: true, data: parsed.data };
}

export interface FetchQuotaSnapshotOptions {
  baseUrl: string;
  serviceToken?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Last known good data to use only when the snapshot service is unavailable. */
  fallbackSnapshot?: QuotaSnapshot;
}

/** Fetches and parses the snapshot. Network and upstream failures are values, not throws. */
export async function fetchQuotaSnapshot(options: FetchQuotaSnapshotOptions): Promise<QuotaSnapshotResult> {
  const fallback = (failure: QuotaSnapshotResult): QuotaSnapshotResult =>
    options.fallbackSnapshot && !options.signal?.aborted
      ? { ok: true, data: options.fallbackSnapshot, stale: true }
      : failure;
  const doFetch = options.fetch ?? fetch;
  const url = new URL(QUOTA_SNAPSHOT_PATH, options.baseUrl).toString();
  let response: Response;
  try {
    response = await doFetch(url, {
      headers: {
        accept: 'application/json',
        ...(options.serviceToken ? { [SERVICE_TOKEN_HEADER]: options.serviceToken } : {}),
      },
      cache: 'no-store',
      signal: options.signal,
    });
  } catch {
    return fallback({ ok: false, error: 'NETWORK_ERROR', message: 'quota snapshot could not be reached' });
  }
  if (!response.ok) {
    const failure: QuotaSnapshotResult = {
      ok: false,
      error: 'UPSTREAM_ERROR',
      message: `quota snapshot request failed with ${response.status}`,
    };
    return response.status >= 500 ? fallback(failure) : failure;
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    return fallback({ ok: false, error: 'INVALID_RESPONSE', message: 'quota snapshot is not JSON' });
  }
  const parsed = parseQuotaSnapshot(json);
  return !parsed.ok && parsed.error === 'INVALID_RESPONSE' ? fallback(parsed) : parsed;
}

export interface QuotaRow {
  providerId: string;
  status: QuotaStatus;
  statusLabel: string;
  /** Share of the tighter window used, 0 to 100, rounded down. */
  usedPercent: number;
  /** The window closest to its limit. */
  tightestWindow: 'hourly' | 'daily';
  resetsAt: string;
  burst: string;
}

const STATUS_LABEL: Record<QuotaStatus, string> = {
  ok: 'Healthy',
  near_limit: 'Near limit',
  exhausted: 'Exhausted',
};
const STATUS_RANK: Record<QuotaStatus, number> = { exhausted: 0, near_limit: 1, ok: 2 };

/** Table rows for the portal: the most urgent providers first. */
export function toQuotaRows(snapshot: QuotaSnapshot): QuotaRow[] {
  return snapshot.providers
    .map((p): QuotaRow => {
      const share = (w: { used: number; limit: number }) => Math.min(1, w.used / w.limit);
      const tightestWindow = share(p.daily) > share(p.hourly) ? 'daily' : 'hourly';
      const window = p[tightestWindow];
      return {
        providerId: p.providerId,
        status: p.status,
        statusLabel: STATUS_LABEL[p.status],
        usedPercent: Math.floor(share(window) * 100),
        tightestWindow,
        resetsAt: window.resetsAt,
        burst: `${p.burst.remaining} of ${p.burst.limit}`,
      };
    })
    .sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.usedPercent - a.usedPercent || a.providerId.localeCompare(b.providerId));
}
