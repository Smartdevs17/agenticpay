/**
 * Feature-flagged edge worker job for tax jurisdiction mapping (#1753).
 *
 * Processes pending payment jurisdiction jobs using the shared contract in
 * `packages/payment-types/tax_jurisdiction_mapping`. Checks feature-flag
 * eligibility per tenant before dispatching to the tax mapping endpoint,
 * deduplicates completed items via KV, retries transient 429/5xx failures, and
 * emits a structured `tax_jurisdiction_mapping.job` JSON log record.
 */

import {
  isTaxMappingEnabledForTenant,
  TAX_JURISDICTION_FLAG_KEY,
  validateTaxJurisdictionJobItem,
  validateTaxMappingFlagPolicy,
  type TaxJurisdictionJobItem,
  type TaxMappingFlagPolicy,
} from '../../../packages/payment-types/tax_jurisdiction_mapping';

export const TAX_MAPPING_DONE_PREFIX = 'tax-jurisdiction:done:';
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_BASE_MS = 100;

const RETRYABLE_STATUS = new Set([408, 425, 429]);

export interface TaxWorkerKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface TaxMappingPostResult {
  status: number;
  duplicate?: boolean;
}

export interface TaxJurisdictionWorkerDeps {
  fetchPending: () => Promise<readonly unknown[]>;
  getFlagPolicy: () => Promise<TaxMappingFlagPolicy> | TaxMappingFlagPolicy;
  postMapping: (item: TaxJurisdictionJobItem, idempotencyKey: string) => Promise<TaxMappingPostResult>;
  kv?: TaxWorkerKv;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  maxAttempts?: number;
  retryBaseMs?: number;
}

export interface TaxJurisdictionJobReport {
  readonly flag: typeof TAX_JURISDICTION_FLAG_KEY;
  readonly processed: number;
  readonly mapped: number;
  readonly duplicates: number;
  readonly skippedFlagDisabled: number;
  readonly failed: number;
  readonly durationMs: number;
}

function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS.has(status) || status >= 500;
}

export async function runTaxJurisdictionMappingJob(
  deps: TaxJurisdictionWorkerDeps,
): Promise<TaxJurisdictionJobReport> {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const retryBaseMs = deps.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;

  const startedMs = now();
  const policy = validateTaxMappingFlagPolicy(await deps.getFlagPolicy());
  const rawItems = await deps.fetchPending();

  let processed = 0;
  let mapped = 0;
  let duplicates = 0;
  let skippedFlagDisabled = 0;
  let failed = 0;

  for (const raw of rawItems) {
    processed += 1;
    let item: TaxJurisdictionJobItem;
    try {
      item = validateTaxJurisdictionJobItem(raw);
    } catch {
      failed += 1;
      continue;
    }

    if (!isTaxMappingEnabledForTenant(item.tenantId, policy)) {
      skippedFlagDisabled += 1;
      continue;
    }

    const doneKey = `${TAX_MAPPING_DONE_PREFIX}${item.idempotencyKey}`;
    if (deps.kv && (await deps.kv.get(doneKey)) !== null) {
      duplicates += 1;
      continue;
    }

    let delivered = false;
    let wasDuplicate = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const res = await deps.postMapping(item, item.idempotencyKey);
        if (res.status >= 200 && res.status < 300) {
          delivered = true;
          wasDuplicate = res.duplicate === true;
          break;
        }
        if (!isRetryableStatus(res.status) || attempt === maxAttempts) {
          break;
        }
      } catch {
        if (attempt === maxAttempts) break;
      }
      await sleep(retryBaseMs * 2 ** (attempt - 1));
    }

    if (delivered) {
      if (deps.kv) {
        await deps.kv.put(doneKey, String(now()), { expirationTtl: 7 * 24 * 60 * 60 });
      }
      if (wasDuplicate) {
        duplicates += 1;
      } else {
        mapped += 1;
      }
    } else {
      failed += 1;
    }
  }

  const report: TaxJurisdictionJobReport = Object.freeze({
    flag: TAX_JURISDICTION_FLAG_KEY,
    processed,
    mapped,
    duplicates,
    skippedFlagDisabled,
    failed,
    durationMs: Math.max(0, now() - startedMs),
  });

  deps.log?.(
    JSON.stringify({
      event: 'tax_jurisdiction_mapping.job',
      ...report,
    }),
  );

  return report;
}
