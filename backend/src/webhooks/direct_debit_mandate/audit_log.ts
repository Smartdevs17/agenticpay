import { createHash } from 'node:crypto';

/**
 * Append-only, hash-chained audit log for direct debit mandates (#1835).
 *
 * Each entry commits to the previous entry's hash, so deleting, reordering or
 * editing an entry breaks the chain. The format is shared with the edge audit
 * job (`workers/src/jobs/direct_debit_mandate.ts`), which re-verifies it with
 * Web Crypto. Do not change the field list without updating both sides.
 *
 *   hash = sha256_hex(JSON.stringify(entry without hash, AUDIT_FIELDS))
 */

export const AUDIT_GENESIS_HASH = '0'.repeat(64);
export const AUDIT_FIELDS = ['seq', 'at', 'mandateId', 'action', 'actor', 'detail', 'prevHash'] as const;

export type MandateAuditAction =
  | 'mandate.created'
  | 'mandate.activated'
  | 'mandate.cancelled'
  | 'mandate.suspended'
  | 'mandate.under_review'
  | 'mandate.reinstated'
  | 'mandate.transition_rejected'
  | 'debit.accepted'
  | 'debit.rejected'
  | 'abuse_report.received';

export type MandateAuditActor = 'provider' | 'public' | 'operator' | 'system';

export interface MandateAuditEntry {
  seq: number;
  /** Unix milliseconds. */
  at: number;
  mandateId: string;
  action: MandateAuditAction;
  actor: MandateAuditActor;
  /** Flat, non-PII facts only: ids, codes, amounts. */
  detail: Record<string, string | number | boolean>;
  prevHash: string;
  hash: string;
}

export function hashAuditEntry(entry: Omit<MandateAuditEntry, 'hash'>): string {
  // `detail` keys are sorted so the hash does not depend on insertion order.
  const detail = Object.fromEntries(Object.entries(entry.detail).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const canonical = JSON.stringify({ ...entry, detail }, [...AUDIT_FIELDS, ...Object.keys(detail)]);
  return createHash('sha256').update(canonical).digest('hex');
}

export class MandateAuditLog {
  private readonly entries: MandateAuditEntry[] = [];

  append(input: Omit<MandateAuditEntry, 'seq' | 'prevHash' | 'hash'>): MandateAuditEntry {
    const previous = this.entries[this.entries.length - 1];
    const body: Omit<MandateAuditEntry, 'hash'> = {
      seq: previous ? previous.seq + 1 : 0,
      at: input.at,
      mandateId: input.mandateId,
      action: input.action,
      actor: input.actor,
      detail: { ...input.detail },
      prevHash: previous ? previous.hash : AUDIT_GENESIS_HASH,
    };
    const entry = Object.freeze({ ...body, hash: hashAuditEntry(body) }) as MandateAuditEntry;
    this.entries.push(entry);
    return entry;
  }

  /** Entries after `afterSeq` (exclusive), oldest first. */
  since(afterSeq = -1, limit = 500): MandateAuditEntry[] {
    return this.entries.filter((entry) => entry.seq > afterSeq).slice(0, limit);
  }

  forMandate(mandateId: string): MandateAuditEntry[] {
    return this.entries.filter((entry) => entry.mandateId === mandateId);
  }

  get head(): string {
    return this.entries[this.entries.length - 1]?.hash ?? AUDIT_GENESIS_HASH;
  }

  get size(): number {
    return this.entries.length;
  }
}

export type AuditChainResult = { ok: true; head: string } | { ok: false; brokenAt: number; reason: string };

export function verifyAuditChain(
  entries: readonly MandateAuditEntry[],
  anchor: { hash: string; seq: number } = { hash: AUDIT_GENESIS_HASH, seq: -1 },
): AuditChainResult {
  let prevHash = anchor.hash;
  let expectedSeq = anchor.seq + 1;
  for (let index = 0; index < entries.length; index++) {
    const { hash, ...body } = entries[index];
    if (body.seq !== expectedSeq) return { ok: false, brokenAt: index, reason: 'sequence gap' };
    if (body.prevHash !== prevHash) return { ok: false, brokenAt: index, reason: 'previous hash mismatch' };
    if (hashAuditEntry(body) !== hash) return { ok: false, brokenAt: index, reason: 'hash mismatch' };
    prevHash = hash;
    expectedSeq += 1;
  }
  return { ok: true, head: prevHash };
}
