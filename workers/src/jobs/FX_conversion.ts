/**
 * Edge job that delivers FX conversion requests exactly once (#1762).
 *
 * Pending conversions are pulled from the backend feed page by page. Each
 * item carries an idempotency key derived by the agent SDK
 * (`packages/agent-sdk/FX_conversion.ts`) and sent as `Idempotency-Key`.
 * Delivery is idempotent in two layers:
 *
 *   - KV marks a key once the backend accepted it, so a later page replay
 *     skips it without a request.
 *   - The backend deduplicates by the same key, so a retry after a lost KV
 *     write or a concurrent worker still creates the conversion only once.
 *
 * Retryable failures (network errors, 408, 425, 429 and 5xx) are retried with
 * backoff. If an item still fails, the page cursor is not advanced, so the
 * next run replays the page; already delivered items are skipped as duplicates.
 * Permanent 4xx failures are recorded and skipped on later runs.
 *
 * Every run logs one structured `fx_conversion.delivery` line with counters.
 */
import { backendFetch, type ServiceAuthEnv } from '../serviceAuth';

export const FX_CONVERSION_FEED_PATH = '/api/v1/fx/conversions/pending';
export const FX_CONVERSION_PATH = '/api/v1/fx/conversions';
export const FX_CONVERSION_SCOPE = 'edge:fx-conversion';
export const FX_IDEMPOTENCY_HEADER = 'Idempotency-Key';
export const FX_CONVERSION_CHECKPOINT_KEY = 'fx-conversion:delivery:checkpoint';
export const FX_DELIVERED_PREFIX = 'fx-conversion:delivered:';
export const FX_FAILED_PREFIX = 'fx-conversion:failed:';
export const FX_DELIVERED_TTL_SECONDS = 7 * 24 * 60 * 60;
export const FX_FAILED_TTL_SECONDS = 24 * 60 * 60;
export const DEFAULT_BATCH_SIZE = 50;
export const MAX_PAGES_PER_RUN = 10;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_BASE_MS = 100;

const IDEMPOTENCY_KEY = /^[A-Za-z0-9:_-]{8,128}$/;
const RETRYABLE_STATUS = new Set([408, 425, 429]);

/** Wire shape shared with `packages/agent-sdk/FX_conversion.ts`. */
export interface FxConversionJob {
  version: 1;
  conversionId: string;
  idempotencyKey: string;
  tenantId: string;
  agentId: string;
  quoteId: string;
  baseCurrency: string;
  quoteCurrency: string;
  rate: string;
  sourceAmountMinor: string;
  destinationAmountMinor: string;
  destinationAccountId: string;
  createdAt: number;
}

export interface FxConversionFeedPage {
  items: FxConversionJob[];
  /** Opaque cursor for the next page, or null when the feed is exhausted. */
  cursor: string | null;
}

export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface FxConversionEnv extends ServiceAuthEnv {
  API_BASE_URL?: string;
  EDGE_CACHE?: KvLike;
}

export interface FxPostResult {
  status: number;
  duplicate?: boolean;
}

export interface FxConversionDeps {
  fetchPage?: (cursor: string | null, limit: number) => Promise<FxConversionFeedPage>;
  postConversion?: (request: FxConversionJob, idempotencyKey: string) => Promise<FxPostResult>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  maxAttempts?: number;
  batchSize?: number;
  retryBaseMs?: number;
}

export type FxDeliveryStatus = 'delivered' | 'duplicate' | 'failed';

export interface FxDeliveryRecord {
  conversionId: string;
  idempotencyKey: string;
  status: FxDeliveryStatus;
  attempts: number;
  /** True when the failure is worth retrying on the next run. */
  retryable?: boolean;
  statusCode?: number;
  error?: string;
}

export interface FxConversionSummary {
  fetched: number;
  delivered: number;
  duplicates: number;
  failed: number;
  retryable: number;
  pages: number;
  cursor: string | null;
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 || RETRYABLE_STATUS.has(status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateJob(request: unknown): asserts request is FxConversionJob {
  if (!isRecord(request)) throw new Error('conversion request must be an object');
  if (request.version !== 1) throw new Error('unsupported conversion request version');
  if (typeof request.conversionId !== 'string' || request.conversionId.length === 0 || request.conversionId.length > 128) {
    throw new Error('conversionId is invalid');
  }
  if (typeof request.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(request.idempotencyKey)) {
    throw new Error('idempotencyKey is invalid');
  }
}

function checkpointKey(cursor: string | null): string {
  return cursor ?? '';
}

export async function deliverConversion(
  request: FxConversionJob,
  env: FxConversionEnv,
  deps: FxConversionDeps = {},
): Promise<FxDeliveryRecord> {
  const maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const baseMs = deps.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const postConversion = deps.postConversion ?? defaultPostConversion(env);

  try {
    validateJob(request);
  } catch (err) {
    return {
      conversionId: typeof (request as { conversionId?: unknown })?.conversionId === 'string'
        ? (request as { conversionId: string }).conversionId
        : 'unknown',
      idempotencyKey: typeof (request as { idempotencyKey?: unknown })?.idempotencyKey === 'string'
        ? (request as { idempotencyKey: string }).idempotencyKey
        : 'unknown',
      status: 'failed',
      attempts: 0,
      retryable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const deliveredKey = FX_DELIVERED_PREFIX + request.idempotencyKey;
  if (await env.EDGE_CACHE?.get(deliveredKey)) {
    return { conversionId: request.conversionId, idempotencyKey: request.idempotencyKey, status: 'duplicate', attempts: 0 };
  }
  const deadKey = FX_FAILED_PREFIX + request.idempotencyKey;
  if (deadKey && (await env.EDGE_CACHE?.get(deadKey))) {
    return { conversionId: request.conversionId, idempotencyKey: request.idempotencyKey, status: 'failed', attempts: 0, retryable: false, error: 'permanently rejected earlier' };
  }

  let attempts = 0;
  let lastError: string | undefined;
  let lastStatus: number | undefined;

  while (attempts < maxAttempts) {
    attempts += 1;
    try {
      const result = await postConversion(request, request.idempotencyKey);
      lastStatus = result.status;
      if (result.status >= 200 && result.status < 300) {
        if (result.duplicate) {
          await env.EDGE_CACHE?.put(deliveredKey, 'duplicate', { expirationTtl: FX_DELIVERED_TTL_SECONDS });
          return { conversionId: request.conversionId, idempotencyKey: request.idempotencyKey, status: 'duplicate', attempts };
        }
        await env.EDGE_CACHE?.put(deliveredKey, 'delivered', { expirationTtl: FX_DELIVERED_TTL_SECONDS });
        return { conversionId: request.conversionId, idempotencyKey: request.idempotencyKey, status: 'delivered', attempts };
      }
      lastError = `backend returned ${result.status}`;
      if (!isRetryableStatus(result.status)) {
        await env.EDGE_CACHE?.put(deadKey, String(result.status), { expirationTtl: FX_FAILED_TTL_SECONDS });
        return {
          conversionId: request.conversionId,
          idempotencyKey: request.idempotencyKey,
          status: 'failed',
          attempts,
          retryable: false,
          statusCode: result.status,
          error: lastError,
        };
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    if (attempts < maxAttempts) await sleep(baseMs * 2 ** (attempts - 1));
  }

  return {
    conversionId: request.conversionId,
    idempotencyKey: request.idempotencyKey,
    status: 'failed',
    attempts,
    retryable: true,
    statusCode: lastStatus,
    error: lastError,
  };
}

async function loadCheckpoint(kv: KvLike | undefined): Promise<string | null> {
  const raw = await kv?.get(FX_CONVERSION_CHECKPOINT_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { cursor?: unknown };
    return typeof parsed.cursor === 'string' ? parsed.cursor : null;
  } catch {
    return null;
  }
}

async function saveCheckpoint(kv: KvLike | undefined, cursor: string | null): Promise<void> {
  await kv?.put(FX_CONVERSION_CHECKPOINT_KEY, JSON.stringify({ cursor, at: Date.now() }));
}

/** Process one bounded batch of pending conversions. */
export async function runFxConversionBatch(
  env: FxConversionEnv,
  deps: FxConversionDeps = {},
): Promise<FxConversionSummary> {
  const log = deps.log ?? ((line: string) => console.info(line));
  const batchSize = deps.batchSize ?? DEFAULT_BATCH_SIZE;
  const fetchPage = deps.fetchPage ?? defaultFetchPage(env);
  let cursor = await loadCheckpoint(env.EDGE_CACHE);

  const summary: FxConversionSummary = {
    fetched: 0,
    delivered: 0,
    duplicates: 0,
    failed: 0,
    retryable: 0,
    pages: 0,
    cursor,
  };

  for (let page = 0; page < MAX_PAGES_PER_RUN; page += 1) {
    const result = await fetchPage(cursor, batchSize);
    if (!isRecord(result) || !Array.isArray(result.items)) {
      throw new Error('conversion feed returned an invalid page');
    }
    summary.pages += 1;
    if (result.items.length === 0) {
      cursor = result.cursor ?? null;
      await saveCheckpoint(env.EDGE_CACHE, cursor);
      break;
    }

    let pageRetryable = false;
    for (const item of result.items) {
      summary.fetched += 1;
      const record = await deliverConversion(item, env, deps);
      if (record.status === 'delivered') summary.delivered += 1;
      else if (record.status === 'duplicate') summary.duplicates += 1;
      else {
        summary.failed += 1;
        if (record.retryable) {
          summary.retryable += 1;
          pageRetryable = true;
        }
      }
    }

    if (pageRetryable) {
      // Keep the cursor so the next run replays the page; delivered items are skipped.
      break;
    }
    cursor = result.cursor ?? null;
    summary.cursor = cursor;
    await saveCheckpoint(env.EDGE_CACHE, cursor);
    if (cursor === null || result.items.length < batchSize) break;
  }

  log(JSON.stringify({
    event: 'fx_conversion.delivery',
    fetched: summary.fetched,
    delivered: summary.delivered,
    duplicates: summary.duplicates,
    failed: summary.failed,
    retryable: summary.retryable,
    pages: summary.pages,
    cursor: checkpointKey(summary.cursor),
  }));
  return summary;
}

function defaultPostConversion(env: FxConversionEnv): (request: FxConversionJob, key: string) => Promise<FxPostResult> {
  return async (request, key) => {
    if (!env.API_BASE_URL) throw new Error('API_BASE_URL is not configured');
    const response = await backendFetch(env, `${env.API_BASE_URL}${FX_CONVERSION_PATH}`, {
      method: 'POST',
      scopes: [FX_CONVERSION_SCOPE],
      headers: { 'Content-Type': 'application/json', [FX_IDEMPOTENCY_HEADER]: key },
      body: JSON.stringify(request),
    });
    return {
      status: response.status,
      duplicate: response.headers.get('Idempotent-Replayed') === 'true',
    };
  };
}

function defaultFetchPage(env: FxConversionEnv): (cursor: string | null, limit: number) => Promise<FxConversionFeedPage> {
  return async (cursor, limit) => {
    if (!env.API_BASE_URL) throw new Error('API_BASE_URL is not configured');
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor) query.set('cursor', cursor);
    const response = await backendFetch(
      env,
      `${env.API_BASE_URL}${FX_CONVERSION_FEED_PATH}?${query.toString()}`,
      { method: 'GET', scopes: [FX_CONVERSION_SCOPE] },
    );
    if (!response.ok) throw new Error(`conversion feed returned ${response.status}`);
    return (await response.json()) as FxConversionFeedPage;
  };
}
