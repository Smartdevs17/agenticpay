/**
 * Edge audit job for direct debit mandates (#1835).
 *
 * The backend writes every mandate transition, debit decision and abuse report
 * to a hash-chained audit log (`backend/src/webhooks/direct_debit_mandate`).
 * This scheduled job pulls the log from the last checkpoint, independently
 * re-verifies the chain with Web Crypto, replays it to rebuild each mandate's
 * state, and raises findings when the log shows something the rules forbid:
 *
 *   chain_broken              (critical) an entry is missing, reordered or edited
 *   debit_on_inactive_mandate (critical) a debit was accepted while the mandate was not active
 *   debit_over_cap            (critical) an accepted debit exceeds the mandate cap or currency
 *   rejected_debit_burst      (warning)  many refused debits on one mandate: probing or a broken merchant integration
 *   review_overdue            (warning)  a mandate sat in under_review / suspended past the SLA
 *
 * The checkpoint (last verified seq, hash and replayed state) only advances
 * past entries that verified, so a broken chain keeps alerting on every run
 * until someone investigates. Each run logs one structured
 * `direct_debit_mandate.audit` line with counters.
 */
import { backendFetch, type ServiceAuthEnv } from '../serviceAuth';

export const DIRECT_DEBIT_AUDIT_PATH = '/api/v1/direct-debit/audit';
export const DIRECT_DEBIT_AUDIT_SCOPE = 'edge:direct-debit-audit';
export const AUDIT_GENESIS_HASH = '0'.repeat(64);
/** Must match backend/src/webhooks/direct_debit_mandate/audit_log.ts. */
export const AUDIT_FIELDS = ['seq', 'at', 'mandateId', 'action', 'actor', 'detail', 'prevHash'] as const;
const CHECKPOINT_KEY = 'direct-debit-mandate-audit:checkpoint';
const PAGE_SIZE = 500;
const MAX_PAGES_PER_RUN = 20;

export interface MandateAuditEntry {
  seq: number;
  at: number;
  mandateId: string;
  action: string;
  actor: string;
  detail: Record<string, string | number | boolean>;
  prevHash: string;
  hash: string;
}

export interface AuditPage {
  entries: MandateAuditEntry[];
  head: string;
  size: number;
}

export type MandateStatus = 'pending' | 'active' | 'suspended' | 'under_review' | 'cancelled';

export interface ReplayedMandate {
  status: MandateStatus;
  currency: string;
  maxAmountMinor: string;
  /** When the mandate entered its current status (unix ms). */
  since: number;
  /** Timestamps of recent refused debits, for burst detection. */
  rejectedDebits: number[];
}

export interface AuditCheckpoint {
  seq: number;
  hash: string;
  mandates: Record<string, ReplayedMandate>;
}

export type FindingKind =
  | 'chain_broken'
  | 'debit_on_inactive_mandate'
  | 'debit_over_cap'
  | 'rejected_debit_burst'
  | 'review_overdue';

export interface AuditFinding {
  kind: FindingKind;
  severity: 'critical' | 'warning';
  mandateId?: string;
  seq?: number;
  message: string;
}

export interface AuditPolicy {
  /** Refused debits on one mandate within `rejectedBurstWindowMs` that raise a warning. */
  rejectedBurstThreshold: number;
  rejectedBurstWindowMs: number;
  /** How long a mandate may stay under_review / suspended before it is flagged. */
  reviewSlaMs: number;
}

export const DEFAULT_AUDIT_POLICY: AuditPolicy = {
  rejectedBurstThreshold: 5,
  rejectedBurstWindowMs: 60 * 60 * 1000,
  reviewSlaMs: 48 * 60 * 60 * 1000,
};

// ---------------------------------------------------------------------------
// Chain verification (same canonical form as the backend)
// ---------------------------------------------------------------------------

export async function hashAuditEntry(entry: Omit<MandateAuditEntry, 'hash'>): Promise<string> {
  const detail = Object.fromEntries(Object.entries(entry.detail ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const canonical = JSON.stringify({ ...entry, detail }, [...AUDIT_FIELDS, ...Object.keys(detail)]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// Replay
// ---------------------------------------------------------------------------

const TRANSITION_TARGET: Record<string, MandateStatus> = {
  'mandate.activated': 'active',
  'mandate.cancelled': 'cancelled',
  'mandate.suspended': 'suspended',
  'mandate.under_review': 'under_review',
  'mandate.reinstated': 'active',
};

/**
 * Verify `entries` against the checkpoint and replay them. Stops at the first
 * entry that does not verify; the returned checkpoint covers only the entries
 * before it.
 */
export async function auditEntries(
  checkpoint: AuditCheckpoint,
  entries: readonly MandateAuditEntry[],
  policy: AuditPolicy = DEFAULT_AUDIT_POLICY,
): Promise<{ checkpoint: AuditCheckpoint; findings: AuditFinding[]; verified: number }> {
  const mandates: Record<string, ReplayedMandate> = structuredClone(checkpoint.mandates);
  const findings: AuditFinding[] = [];
  let { seq, hash } = checkpoint;
  let verified = 0;

  for (const entry of entries) {
    const { hash: claimed, ...body } = entry;
    if (body.seq !== seq + 1 || body.prevHash !== hash || (await hashAuditEntry(body)) !== claimed) {
      findings.push({
        kind: 'chain_broken',
        severity: 'critical',
        seq: body.seq,
        mandateId: body.mandateId,
        message: body.seq !== seq + 1 ? `expected seq ${seq + 1}, got ${body.seq}` : 'entry hash does not chain',
      });
      break;
    }
    seq = body.seq;
    hash = claimed;
    verified += 1;
    replay(mandates, entry, findings, policy);
  }
  return { checkpoint: { seq, hash, mandates }, findings, verified };
}

function replay(
  mandates: Record<string, ReplayedMandate>,
  entry: MandateAuditEntry,
  findings: AuditFinding[],
  policy: AuditPolicy,
): void {
  const mandate = mandates[entry.mandateId];
  switch (entry.action) {
    case 'mandate.created':
      mandates[entry.mandateId] = {
        status: 'pending',
        currency: String(entry.detail.currency),
        maxAmountMinor: String(entry.detail.maxAmountMinor),
        since: entry.at,
        rejectedDebits: [],
      };
      return;
    case 'debit.accepted': {
      if (!mandate || mandate.status !== 'active') {
        findings.push({
          kind: 'debit_on_inactive_mandate',
          severity: 'critical',
          mandateId: entry.mandateId,
          seq: entry.seq,
          message: `debit ${String(entry.detail.debitId)} accepted while mandate was ${mandate?.status ?? 'unknown'}`,
        });
        return;
      }
      const amount = String(entry.detail.amountMinor);
      if (!/^\d+$/.test(amount) || BigInt(amount) > BigInt(mandate.maxAmountMinor) || entry.detail.currency !== mandate.currency) {
        findings.push({
          kind: 'debit_over_cap',
          severity: 'critical',
          mandateId: entry.mandateId,
          seq: entry.seq,
          message: `debit ${String(entry.detail.debitId)} of ${amount} ${String(entry.detail.currency)} exceeds mandate ${mandate.maxAmountMinor} ${mandate.currency}`,
        });
      }
      return;
    }
    case 'debit.rejected': {
      if (!mandate) return;
      mandate.rejectedDebits = [...mandate.rejectedDebits.filter((at) => entry.at - at < policy.rejectedBurstWindowMs), entry.at];
      if (mandate.rejectedDebits.length === policy.rejectedBurstThreshold) {
        findings.push({
          kind: 'rejected_debit_burst',
          severity: 'warning',
          mandateId: entry.mandateId,
          seq: entry.seq,
          message: `${mandate.rejectedDebits.length} debits refused within ${Math.round(policy.rejectedBurstWindowMs / 60000)} min`,
        });
      }
      return;
    }
    default: {
      const target = TRANSITION_TARGET[entry.action];
      if (target && mandate) {
        mandate.status = target;
        mandate.since = entry.at;
      }
    }
  }
}

export function overdueReviews(checkpoint: AuditCheckpoint, now: number, policy: AuditPolicy = DEFAULT_AUDIT_POLICY): AuditFinding[] {
  return Object.entries(checkpoint.mandates)
    .filter(([, mandate]) => (mandate.status === 'under_review' || mandate.status === 'suspended') && now - mandate.since > policy.reviewSlaMs)
    .map(([mandateId, mandate]) => ({
      kind: 'review_overdue' as const,
      severity: 'warning' as const,
      mandateId,
      message: `mandate ${mandate.status} for ${Math.floor((now - mandate.since) / 3_600_000)} h`,
    }));
}

// ---------------------------------------------------------------------------
// Scheduled job
// ---------------------------------------------------------------------------

interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface DirectDebitAuditEnv extends ServiceAuthEnv {
  API_BASE_URL?: string;
  EDGE_CACHE?: KvLike;
}

export interface DirectDebitAuditDeps {
  fetchPage?: (after: number, limit: number) => Promise<AuditPage>;
  /** Called once per run with all findings, when there are any. Wire to paging / Slack. */
  alert?: (findings: AuditFinding[]) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  policy?: AuditPolicy;
}

export interface DirectDebitAuditSummary {
  ok: boolean;
  fetched: number;
  verified: number;
  checkpointSeq: number;
  head: string;
  findings: AuditFinding[];
  counts: Partial<Record<FindingKind, number>>;
}

export async function runDirectDebitMandateAudit(
  env: DirectDebitAuditEnv,
  deps: DirectDebitAuditDeps = {},
): Promise<DirectDebitAuditSummary> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.info(line));
  const policy = deps.policy ?? DEFAULT_AUDIT_POLICY;
  const fetchPage = deps.fetchPage ?? backendAuditPage(env);

  let checkpoint = await loadCheckpoint(env.EDGE_CACHE);
  const findings: AuditFinding[] = [];
  let fetched = 0;
  let verified = 0;
  let head = checkpoint.hash;
  let broken = false;

  for (let page = 0; page < MAX_PAGES_PER_RUN; page++) {
    const result = await fetchPage(checkpoint.seq, PAGE_SIZE);
    head = result.head;
    fetched += result.entries.length;
    if (result.entries.length === 0) break;
    const audited = await auditEntries(checkpoint, result.entries, policy);
    findings.push(...audited.findings);
    verified += audited.verified;
    checkpoint = audited.checkpoint;
    broken = audited.findings.some((finding) => finding.kind === 'chain_broken');
    if (broken || result.entries.length < PAGE_SIZE) break;
  }
  if (!broken && fetched === verified && head !== checkpoint.hash && fetched < PAGE_SIZE * MAX_PAGES_PER_RUN) {
    // The backend's head moved without handing us the entries that lead to it.
    findings.push({ kind: 'chain_broken', severity: 'critical', message: 'backend head does not match the verified chain' });
    broken = true;
  }
  findings.push(...overdueReviews(checkpoint, now(), policy));

  await env.EDGE_CACHE?.put(CHECKPOINT_KEY, JSON.stringify(checkpoint));
  const counts: Partial<Record<FindingKind, number>> = {};
  for (const finding of findings) counts[finding.kind] = (counts[finding.kind] ?? 0) + 1;
  if (findings.length > 0) await deps.alert?.(findings);

  const ok = !findings.some((finding) => finding.severity === 'critical');
  log(JSON.stringify({
    event: 'direct_debit_mandate.audit',
    ok,
    fetched,
    verified,
    checkpointSeq: checkpoint.seq,
    mandates: Object.keys(checkpoint.mandates).length,
    counts,
  }));
  return { ok, fetched, verified, checkpointSeq: checkpoint.seq, head, findings, counts };
}

async function loadCheckpoint(kv: KvLike | undefined): Promise<AuditCheckpoint> {
  const raw = await kv?.get(CHECKPOINT_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as AuditCheckpoint;
      if (Number.isSafeInteger(parsed.seq) && typeof parsed.hash === 'string' && parsed.mandates) return parsed;
    } catch {
      // fall through: a corrupt checkpoint means re-verifying from genesis
    }
  }
  return { seq: -1, hash: AUDIT_GENESIS_HASH, mandates: {} };
}

function backendAuditPage(env: DirectDebitAuditEnv) {
  return async (after: number, limit: number): Promise<AuditPage> => {
    if (!env.API_BASE_URL) throw new Error('API_BASE_URL is not configured');
    const url = new URL(DIRECT_DEBIT_AUDIT_PATH, env.API_BASE_URL);
    url.searchParams.set('after', String(after));
    url.searchParams.set('limit', String(limit));
    const response = await backendFetch(env, url.toString(), { method: 'GET', scopes: [DIRECT_DEBIT_AUDIT_SCOPE] });
    if (!response.ok) throw new Error(`audit feed returned ${response.status}`);
    const { data } = (await response.json()) as { data: AuditPage };
    return data;
  };
}
