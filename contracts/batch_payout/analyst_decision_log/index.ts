/**
 * Analyst decision manifest for one batch payout job (#1768).
 *
 * Analyst decisions can arrive from several reviewers and in any order. This
 * module rebases them into one deterministic manifest: decisions are validated,
 * sorted by time then id, appended to the hash-chained log
 * (`contracts/receipt_chain/analyst_decision_log.ts`) and summarized per payout
 * item. The manifest digest covers the whole document, so a job runner can
 * verify the manifest and its chain before executing payouts.
 */
import {
  ANALYST_DECISION_GENESIS_DIGEST,
  AnalystDecisionLogError,
  appendAnalystDecision,
  digestAnalystDecision,
  validateAnalystDecisionInput,
  verifyAnalystDecisionLog,
  type AnalystDecisionInput,
  type AnalystDecisionKind,
  type AnalystDecisionLogEntry,
} from '../../receipt_chain/analyst_decision_log';

export const ANALYST_DECISION_MANIFEST_VERSION = 1 as const;
export const MAX_MANIFEST_DECISIONS = 1000;

export interface AnalystDecisionSummary {
  itemId: string;
  finalDecision: AnalystDecisionKind;
  decidedBy: string;
  decidedAt: number;
  decisions: number;
}

export interface AnalystDecisionManifest {
  manifestVersion: typeof ANALYST_DECISION_MANIFEST_VERSION;
  batchId: string;
  jobId: string;
  createdAt: number;
  log: AnalystDecisionLogEntry[];
  items: AnalystDecisionSummary[];
  summary: {
    items: number;
    decisions: number;
    approved: number;
    rejected: number;
    held: number;
    released: number;
  };
  manifestDigest: string;
}

export interface AnalystDecisionManifestEvent {
  type:
    | 'analyst_decision_log.manifest_built'
    | 'analyst_decision_log.manifest_invalid'
    | 'analyst_decision_log.manifest_verified';
  jobId?: string;
  batchId?: string;
  items?: number;
  decisions?: number;
  reason?: string;
}

export interface BuildAnalystDecisionManifestInput {
  batchId: string;
  jobId: string;
  createdAt: number;
  decisions: readonly AnalystDecisionInput[];
  onEvent?: (event: AnalystDecisionManifestEvent) => void;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function emit(onEvent: BuildAnalystDecisionManifestInput['onEvent'], event: AnalystDecisionManifestEvent): void {
  try {
    onEvent?.(event);
  } catch {
    // Observability must never break manifest construction.
  }
}

async function digestManifestBody(manifest: Omit<AnalystDecisionManifest, 'manifestDigest'>): Promise<string> {
  const canonical = JSON.stringify({
    manifestVersion: manifest.manifestVersion,
    batchId: manifest.batchId,
    jobId: manifest.jobId,
    createdAt: manifest.createdAt,
    log: manifest.log.map((entry) => ({
      seq: entry.seq,
      decisionId: entry.decisionId,
      batchId: entry.batchId,
      itemId: entry.itemId,
      analystId: entry.analystId,
      decision: entry.decision,
      reason: entry.reason ?? null,
      at: entry.at,
      previousDigest: entry.previousDigest,
      digest: entry.digest,
    })),
    items: manifest.items.map((item) => ({
      itemId: item.itemId,
      finalDecision: item.finalDecision,
      decidedBy: item.decidedBy,
      decidedAt: item.decidedAt,
      decisions: item.decisions,
    })),
    summary: manifest.summary,
  });
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function buildAnalystDecisionManifest(input: BuildAnalystDecisionManifestInput): Promise<AnalystDecisionManifest> {
  try {
    if (typeof input !== 'object' || input === null) throw new AnalystDecisionLogError('manifest input must be an object');
    if (typeof input.batchId !== 'string' || !ID.test(input.batchId)) throw new AnalystDecisionLogError('batchId is invalid');
    if (typeof input.jobId !== 'string' || !ID.test(input.jobId)) throw new AnalystDecisionLogError('jobId is invalid');
    if (typeof input.createdAt !== 'number' || !Number.isSafeInteger(input.createdAt) || input.createdAt < 0) {
      throw new AnalystDecisionLogError('createdAt must be a unix timestamp in seconds');
    }
    if (!Array.isArray(input.decisions) || input.decisions.length === 0 || input.decisions.length > MAX_MANIFEST_DECISIONS) {
      throw new AnalystDecisionLogError(`decisions must contain 1-${MAX_MANIFEST_DECISIONS} entries`);
    }
    const validated = input.decisions.map((decision) => validateAnalystDecisionInput(decision));
    const seen = new Set<string>();
    for (const decision of validated) {
      if (decision.batchId !== input.batchId) throw new AnalystDecisionLogError(`decision ${decision.decisionId} belongs to another batch`);
      if (decision.at > input.createdAt) throw new AnalystDecisionLogError(`decision ${decision.decisionId} is later than the manifest`);
      if (seen.has(decision.decisionId)) throw new AnalystDecisionLogError(`decision ${decision.decisionId} is duplicated`);
      seen.add(decision.decisionId);
    }

    const ordered = [...validated].sort((a, b) => (a.at !== b.at ? a.at - b.at : a.decisionId < b.decisionId ? -1 : a.decisionId > b.decisionId ? 1 : 0));
    const log: AnalystDecisionLogEntry[] = [];
    for (const decision of ordered) log.push(await appendAnalystDecision(log, decision));

    const itemsById = new Map<string, AnalystDecisionSummary>();
    for (const entry of log) {
      const existing = itemsById.get(entry.itemId);
      itemsById.set(entry.itemId, {
        itemId: entry.itemId,
        finalDecision: entry.decision,
        decidedBy: entry.analystId,
        decidedAt: entry.at,
        decisions: (existing?.decisions ?? 0) + 1,
      });
    }
    const items = [...itemsById.values()].sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
    const summary = {
      items: items.length,
      decisions: log.length,
      approved: items.filter((item) => item.finalDecision === 'approve').length,
      rejected: items.filter((item) => item.finalDecision === 'reject').length,
      held: items.filter((item) => item.finalDecision === 'hold').length,
      released: items.filter((item) => item.finalDecision === 'release').length,
    };
    const body: Omit<AnalystDecisionManifest, 'manifestDigest'> = {
      manifestVersion: ANALYST_DECISION_MANIFEST_VERSION,
      batchId: input.batchId,
      jobId: input.jobId,
      createdAt: input.createdAt,
      log,
      items,
      summary,
    };
    const manifest: AnalystDecisionManifest = { ...body, manifestDigest: await digestManifestBody(body) };
    emit(input.onEvent, {
      type: 'analyst_decision_log.manifest_built',
      jobId: manifest.jobId,
      batchId: manifest.batchId,
      items: manifest.summary.items,
      decisions: manifest.summary.decisions,
    });
    return manifest;
  } catch (err) {
    emit(input?.onEvent, { type: 'analyst_decision_log.manifest_invalid', reason: err instanceof Error ? err.message : 'invalid' });
    throw err;
  }
}

export interface AnalystDecisionManifestVerification {
  valid: boolean;
  reasons: string[];
}

export async function verifyAnalystDecisionManifest(manifest: AnalystDecisionManifest): Promise<AnalystDecisionManifestVerification> {
  const reasons: string[] = [];
  if (typeof manifest !== 'object' || manifest === null) return { valid: false, reasons: ['manifest_missing'] };
  if (manifest.manifestVersion !== ANALYST_DECISION_MANIFEST_VERSION) reasons.push('manifest_version');
  if (!Array.isArray(manifest.log) || !Array.isArray(manifest.items)) reasons.push('manifest_shape');
  if (reasons.length > 0) return { valid: false, reasons };

  for (const entry of manifest.log) {
    if (entry.batchId !== manifest.batchId) {
      reasons.push(`entry_batch:${entry.seq}`);
      break;
    }
  }
  const chain = await verifyAnalystDecisionLog(manifest.log, ANALYST_DECISION_GENESIS_DIGEST);
  if (!chain.valid) reasons.push(`chain_${chain.reason ?? 'invalid'}@${String(chain.brokenAt)}`);

  for (const entry of manifest.log) {
    const { digest: _digest, ...body } = entry;
    const recomputed = await digestAnalystDecision(body);
    if (recomputed !== entry.digest) {
      reasons.push(`entry_digest:${entry.seq}`);
      break;
    }
  }

  const lastByItem = new Map<string, AnalystDecisionLogEntry>();
  const countByItem = new Map<string, number>();
  for (const entry of manifest.log) {
    lastByItem.set(entry.itemId, entry);
    countByItem.set(entry.itemId, (countByItem.get(entry.itemId) ?? 0) + 1);
  }
  if (lastByItem.size !== manifest.items.length) reasons.push('items_length');
  if (manifest.summary.items !== lastByItem.size || manifest.summary.decisions !== manifest.log.length) reasons.push('summary_counts');
  for (const item of manifest.items) {
    const last = lastByItem.get(item.itemId);
    if (!last || last.decision !== item.finalDecision || last.analystId !== item.decidedBy || last.at !== item.decidedAt || countByItem.get(item.itemId) !== item.decisions) {
      reasons.push(`item_mismatch:${item.itemId}`);
      break;
    }
  }

  const { manifestDigest, ...body } = manifest;
  if ((await digestManifestBody(body as Omit<AnalystDecisionManifest, 'manifestDigest'>)) !== manifestDigest) reasons.push('manifest_digest');

  return { valid: reasons.length === 0, reasons };
}
