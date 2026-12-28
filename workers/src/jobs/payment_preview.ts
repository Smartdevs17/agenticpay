/**
 * Scheduled edge job for payment preview human-in-the-loop (HITL) review sweeps (#1722).
 *
 * Pulls open `pending_review` payment previews from the backend, independently
 * re-verifies each preview's SHA-256 `previewDigest` using Web Crypto, expires
 * previews past `expiresAt`, and raises deduplicated SLA breach / integrity
 * findings:
 *
 *   digest_tampered (critical) stored previewDigest does not match recomputed terms
 *   sla_breached    (warning)  pending preview has passed `reviewSlaAt` without quorum
 *   sla_approaching (info)     pending preview is within `warningLeadMs` of `reviewSlaAt`
 *   expired         (info)     pending preview passed `expiresAt` and was expired
 *
 * A KV checkpoint tracks escalated preview IDs so repeated cron sweeps do not
 * emit duplicate SLA alerts while still alerting immediately on any digest
 * tampering. Each run emits one structured `payment_preview.review_sweep` log
 * line plus optional observability hooks.
 */
import { backendFetch, type ServiceAuthEnv } from '../serviceAuth';
import {
  computePaymentPreviewDigest,
  type PaymentPreview,
  type PreviewObservabilityHooks,
} from '../../../packages/plan-dsl/payment_preview';

export const PAYMENT_PREVIEW_PENDING_PATH = '/api/v1/payment-previews/pending';
export const PAYMENT_PREVIEW_EXPIRE_PATH = '/api/v1/payment-previews/expire';
export const PAYMENT_PREVIEW_SWEEP_SCOPE = 'edge:payment-preview-sweep';
const CHECKPOINT_KEY = 'payment-preview-review:checkpoint';
const PAGE_SIZE = 100;
const MAX_PAGES_PER_RUN = 20;

export interface PendingPreviewsPage {
  previews: PaymentPreview[];
  nextCursor: string | null;
}

export type ReviewSweepFindingKind =
  | 'digest_tampered'
  | 'sla_breached'
  | 'sla_approaching'
  | 'expired';

export interface ReviewSweepFinding {
  kind: ReviewSweepFindingKind;
  severity: 'critical' | 'warning' | 'info';
  previewId: string;
  tenantId: string;
  message: string;
}

export interface ReviewSweepCheckpoint {
  /** Map of previewId -> unix ms when SLA breach was escalated. */
  escalated: Record<string, number>;
  lastRunAt: number;
}

export interface ReviewSweepPolicy {
  /** Raise `sla_approaching` when remaining SLA time is <= this value (default 15 min). */
  warningLeadMs: number;
  /** Retain escalated IDs in checkpoint for this long before pruning (default 7 days). */
  escalationRetentionMs: number;
}

export const DEFAULT_REVIEW_SWEEP_POLICY: ReviewSweepPolicy = {
  warningLeadMs: 15 * 60 * 1000,
  escalationRetentionMs: 7 * 24 * 60 * 60 * 1000,
};

export interface ReviewSweepKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface ReviewSweepRunResult {
  scanned: number;
  expiredCount: number;
  escalatedCount: number;
  tamperedCount: number;
  failedExpirations: string[];
  findings: ReviewSweepFinding[];
  truncated: boolean;
}

export interface ReviewSweepDependencies {
  fetchPendingPage: (cursor: string | null, limit: number) => Promise<PendingPreviewsPage>;
  expirePreview: (previewId: string, tenantId: string, reason: string) => Promise<void>;
  kv: ReviewSweepKv;
  now?: number;
  policy?: Partial<ReviewSweepPolicy>;
  hooks?: PreviewObservabilityHooks;
}

function parseCheckpoint(raw: string | null): ReviewSweepCheckpoint {
  if (!raw) return { escalated: {}, lastRunAt: 0 };
  try {
    const parsed = JSON.parse(raw) as Partial<ReviewSweepCheckpoint>;
    return {
      escalated: parsed.escalated && typeof parsed.escalated === 'object' ? { ...parsed.escalated } : {},
      lastRunAt: typeof parsed.lastRunAt === 'number' ? parsed.lastRunAt : 0,
    };
  } catch {
    return { escalated: {}, lastRunAt: 0 };
  }
}

function pruneEscalations(
  escalated: Record<string, number>,
  now: number,
  retentionMs: number,
): Record<string, number> {
  const next: Record<string, number> = {};
  for (const [id, at] of Object.entries(escalated)) {
    if (now - at < retentionMs) next[id] = at;
  }
  return next;
}

/**
 * Evaluate a single pending preview for digest integrity, expiry, or SLA breach.
 */
export async function inspectPendingPreview(
  preview: PaymentPreview,
  now: number,
  policy: ReviewSweepPolicy,
  alreadyEscalated: boolean,
): Promise<ReviewSweepFinding | null> {
  const recomputed = await computePaymentPreviewDigest(preview);
  if (recomputed !== preview.previewDigest) {
    return {
      kind: 'digest_tampered',
      severity: 'critical',
      previewId: preview.previewId,
      tenantId: preview.tenantId,
      message: `previewDigest mismatch: expected ${recomputed}, found ${preview.previewDigest}`,
    };
  }

  if (now >= preview.expiresAt) {
    return {
      kind: 'expired',
      severity: 'info',
      previewId: preview.previewId,
      tenantId: preview.tenantId,
      message: `preview expired at ${preview.expiresAt} without completing ${preview.requiredReviewers} required review(s)`,
    };
  }

  if (preview.reviewSlaAt !== null) {
    if (now >= preview.reviewSlaAt) {
      if (alreadyEscalated) return null;
      return {
        kind: 'sla_breached',
        severity: 'warning',
        previewId: preview.previewId,
        tenantId: preview.tenantId,
        message: `human review SLA breached (slaAt=${preview.reviewSlaAt}, reviews=${preview.reviews.length}/${preview.requiredReviewers})`,
      };
    }
    if (preview.reviewSlaAt - now <= policy.warningLeadMs && !alreadyEscalated) {
      return {
        kind: 'sla_approaching',
        severity: 'info',
        previewId: preview.previewId,
        tenantId: preview.tenantId,
        message: `human review SLA approaching in ${Math.max(0, preview.reviewSlaAt - now)}ms`,
      };
    }
  }

  return null;
}

/**
 * Sweep open `pending_review` payment previews across pages, verify digests,
 * expire overdue previews, and deduplicate SLA escalations via KV.
 */
export async function runPaymentPreviewReviewSweep(
  deps: ReviewSweepDependencies,
): Promise<ReviewSweepRunResult> {
  const now = deps.now ?? Date.now();
  const policy: ReviewSweepPolicy = {
    ...DEFAULT_REVIEW_SWEEP_POLICY,
    ...deps.policy,
  };
  const checkpoint = parseCheckpoint(await deps.kv.get(CHECKPOINT_KEY));
  const escalated = pruneEscalations(checkpoint.escalated, now, policy.escalationRetentionMs);

  const findings: ReviewSweepFinding[] = [];
  const failedExpirations: string[] = [];
  let scanned = 0;
  let expiredCount = 0;
  let escalatedCount = 0;
  let tamperedCount = 0;
  let cursor: string | null = null;
  let pages = 0;
  let truncated = false;

  while (pages < MAX_PAGES_PER_RUN) {
    const page = await deps.fetchPendingPage(cursor, PAGE_SIZE);
    pages += 1;

    for (const preview of page.previews) {
      scanned += 1;
      if (preview.status !== 'pending_review') continue;

      const finding = await inspectPendingPreview(
        preview,
        now,
        policy,
        Object.prototype.hasOwnProperty.call(escalated, preview.previewId),
      );
      if (!finding) continue;

      findings.push(finding);

      if (finding.kind === 'digest_tampered') {
        tamperedCount += 1;
      } else if (finding.kind === 'sla_breached') {
        escalated[preview.previewId] = now;
        escalatedCount += 1;
      } else if (finding.kind === 'expired') {
        try {
          await deps.expirePreview(preview.previewId, preview.tenantId, 'preview_expired');
          expiredCount += 1;
          delete escalated[preview.previewId];
        } catch {
          failedExpirations.push(preview.previewId);
        }
      }
    }

    if (!page.nextCursor) break;
    cursor = page.nextCursor;
    if (pages === MAX_PAGES_PER_RUN) {
      truncated = true;
    }
  }

  await deps.kv.put(CHECKPOINT_KEY, JSON.stringify({ escalated, lastRunAt: now }));

  const summary = {
    scanned,
    expiredCount,
    escalatedCount,
    tamperedCount,
    failedExpirations: failedExpirations.length,
    truncated,
  };

  deps.hooks?.onMetric?.('payment_preview.sweep.scanned', scanned);
  deps.hooks?.onMetric?.('payment_preview.sweep.expired', expiredCount);
  deps.hooks?.onMetric?.('payment_preview.sweep.escalated', escalatedCount);
  deps.hooks?.onMetric?.('payment_preview.sweep.tampered', tamperedCount);
  deps.hooks?.onLog?.('payment_preview.review_sweep', summary);
  deps.hooks?.onTrace?.('payment_preview.review_sweep', summary);

  return {
    scanned,
    expiredCount,
    escalatedCount,
    tamperedCount,
    failedExpirations,
    findings,
    truncated,
  };
}

export interface PaymentPreviewWorkerEnv extends ServiceAuthEnv {
  BACKEND_ORIGIN: string;
  PAYMENT_PREVIEW_KV: ReviewSweepKv;
}

/**
 * Cloudflare Worker scheduled handler wiring `backendFetch` mTLS/service auth.
 */
export async function handleScheduledPaymentPreviewSweep(
  env: PaymentPreviewWorkerEnv,
  now = Date.now(),
  hooks?: PreviewObservabilityHooks,
): Promise<ReviewSweepRunResult> {
  return runPaymentPreviewReviewSweep({
    now,
    kv: env.PAYMENT_PREVIEW_KV,
    hooks,
    fetchPendingPage: async (cursor, limit) => {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (cursor) qs.set('cursor', cursor);
      const url = `${env.BACKEND_ORIGIN.replace(/\/$/, '')}${PAYMENT_PREVIEW_PENDING_PATH}?${qs.toString()}`;
      const res = await backendFetch(env, url, { method: 'GET' }, [PAYMENT_PREVIEW_SWEEP_SCOPE]);
      if (!res.ok) {
        throw new Error(`failed to fetch pending payment previews (${res.status})`);
      }
      return (await res.json()) as PendingPreviewsPage;
    },
    expirePreview: async (previewId, tenantId, reason) => {
      const url = `${env.BACKEND_ORIGIN.replace(/\/$/, '')}${PAYMENT_PREVIEW_EXPIRE_PATH}`;
      const res = await backendFetch(
        env,
        url,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ previewId, tenantId, reason }),
        },
        [PAYMENT_PREVIEW_SWEEP_SCOPE],
      );
      if (!res.ok) {
        throw new Error(`failed to expire payment preview ${previewId} (${res.status})`);
      }
    },
  });
}
