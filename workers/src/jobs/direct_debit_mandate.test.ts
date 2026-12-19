import { describe, expect, it, vi } from 'vitest';
// The backend writes the log; verifying its real output pins the cross-runtime
// hash format (node:crypto -> Web Crypto).
import { MandateAuditLog } from '../../../backend/src/webhooks/direct_debit_mandate/audit_log';
import {
  AUDIT_GENESIS_HASH,
  auditEntries,
  hashAuditEntry,
  overdueReviews,
  runDirectDebitMandateAudit,
  type AuditPage,
  type MandateAuditEntry,
} from './direct_debit_mandate';

const T = 1_800_000_000_000;
const HOUR = 3_600_000;

function backendLog() {
  const log = new MandateAuditLog();
  log.append({ at: T, mandateId: 'md_1', action: 'mandate.created', actor: 'provider', detail: { merchantId: 'm_1', currency: 'GBP', maxAmountMinor: '5000' } });
  log.append({ at: T + 1, mandateId: 'md_1', action: 'mandate.activated', actor: 'provider', detail: { from: 'pending' } });
  log.append({ at: T + 2, mandateId: 'md_1', action: 'debit.accepted', actor: 'provider', detail: { debitId: 'db_1', amountMinor: '4000', currency: 'GBP' } });
  return log;
}

function memoryKv() {
  const store = new Map<string, string>();
  return { store, get: async (key: string) => store.get(key) ?? null, put: async (key: string, value: string) => void store.set(key, value) };
}

function pager(entries: MandateAuditEntry[], head = entries.at(-1)?.hash ?? AUDIT_GENESIS_HASH) {
  return vi.fn(async (after: number, limit: number): Promise<AuditPage> => ({
    entries: entries.filter((entry) => entry.seq > after).slice(0, limit),
    head,
    size: entries.length,
  }));
}

const genesis = () => ({ seq: -1, hash: AUDIT_GENESIS_HASH, mandates: {} });

/** Append an entry with a correct hash, as a compromised or buggy backend could. */
async function forge(previous: MandateAuditEntry, body: Omit<MandateAuditEntry, 'seq' | 'prevHash' | 'hash'>): Promise<MandateAuditEntry> {
  const unsigned = { ...body, seq: previous.seq + 1, prevHash: previous.hash };
  return { ...unsigned, hash: await hashAuditEntry(unsigned) };
}

describe('direct debit audit chain', () => {
  it('re-derives the backend hashes with Web Crypto', async () => {
    for (const entry of backendLog().since()) {
      const { hash, ...body } = entry;
      expect(await hashAuditEntry(body)).toBe(hash);
    }
  });

  it('verifies and replays a clean log without findings', async () => {
    const result = await auditEntries(genesis(), backendLog().since());
    expect(result.findings).toEqual([]);
    expect(result.verified).toBe(3);
    expect(result.checkpoint.mandates.md_1).toMatchObject({ status: 'active', currency: 'GBP', maxAmountMinor: '5000' });
  });

  it('stops at an edited or missing entry and does not advance past it', async () => {
    const entries = backendLog().since();
    const edited = await auditEntries(genesis(), [entries[0], { ...entries[1], actor: 'operator' }, entries[2]]);
    expect(edited.findings).toEqual([expect.objectContaining({ kind: 'chain_broken', severity: 'critical', seq: 1 })]);
    expect(edited.checkpoint.seq).toBe(0);

    const dropped = await auditEntries(genesis(), [entries[0], entries[2]]);
    expect(dropped.findings[0]).toMatchObject({ kind: 'chain_broken', message: 'expected seq 1, got 2' });
  });

  it('flags debits the rules forbid even when the chain itself is intact', async () => {
    const entries = backendLog().since();
    const overCap = await forge(entries[2], { at: T + 3, mandateId: 'md_1', action: 'debit.accepted', actor: 'provider', detail: { debitId: 'db_2', amountMinor: '5001', currency: 'GBP' } });
    const suspended = await forge(overCap, { at: T + 4, mandateId: 'md_1', action: 'mandate.suspended', actor: 'provider', detail: { from: 'active' } });
    const whileSuspended = await forge(suspended, { at: T + 5, mandateId: 'md_1', action: 'debit.accepted', actor: 'provider', detail: { debitId: 'db_3', amountMinor: '1', currency: 'GBP' } });

    const result = await auditEntries(genesis(), [...entries, overCap, suspended, whileSuspended]);
    expect(result.findings.map(({ kind, seq }) => ({ kind, seq }))).toEqual([
      { kind: 'debit_over_cap', seq: 3 },
      { kind: 'debit_on_inactive_mandate', seq: 5 },
    ]);
  });

  it('warns once on a burst of refused debits', async () => {
    const entries = backendLog().since();
    let last: MandateAuditEntry = entries[2];
    const rejected: MandateAuditEntry[] = [];
    for (let i = 0; i < 6; i++) {
      last = await forge(last, { at: T + 10 + i, mandateId: 'md_1', action: 'debit.rejected', actor: 'provider', detail: { debitId: `db_r${i}`, code: 'AMOUNT_EXCEEDS_MANDATE' } });
      rejected.push(last);
    }
    const result = await auditEntries(genesis(), [...entries, ...rejected]);
    expect(result.findings).toEqual([expect.objectContaining({ kind: 'rejected_debit_burst', severity: 'warning', seq: 7 })]);
  });

  it('flags mandates left in review past the SLA', () => {
    const checkpoint = {
      ...genesis(),
      mandates: {
        md_1: { status: 'under_review' as const, currency: 'GBP', maxAmountMinor: '1', since: T, rejectedDebits: [] },
        md_2: { status: 'active' as const, currency: 'GBP', maxAmountMinor: '1', since: T, rejectedDebits: [] },
      },
    };
    expect(overdueReviews(checkpoint, T + 47 * HOUR)).toEqual([]);
    expect(overdueReviews(checkpoint, T + 49 * HOUR)).toEqual([expect.objectContaining({ kind: 'review_overdue', mandateId: 'md_1' })]);
  });
});

describe('runDirectDebitMandateAudit', () => {
  it('checkpoints in KV and only fetches new entries on the next run', async () => {
    const log = backendLog();
    const kv = memoryKv();
    const lines: string[] = [];

    const first = await runDirectDebitMandateAudit({ EDGE_CACHE: kv }, { fetchPage: pager(log.since()), now: () => T, log: (line) => lines.push(line) });
    expect(first).toMatchObject({ ok: true, fetched: 3, verified: 3, checkpointSeq: 2, findings: [] });
    expect(JSON.parse(lines[0])).toMatchObject({ event: 'direct_debit_mandate.audit', ok: true, verified: 3, mandates: 1 });

    log.append({ at: T + 3, mandateId: 'md_1', action: 'mandate.cancelled', actor: 'provider', detail: { from: 'active' } });
    const fetchPage = pager(log.since());
    const second = await runDirectDebitMandateAudit({ EDGE_CACHE: kv }, { fetchPage, now: () => T, log: () => {} });
    expect(fetchPage).toHaveBeenCalledWith(2, 500);
    expect(second).toMatchObject({ ok: true, fetched: 1, checkpointSeq: 3 });
    expect(JSON.parse(kv.store.values().next().value as string).mandates.md_1.status).toBe('cancelled');
  });

  it('alerts on a broken chain and keeps alerting until it is fixed', async () => {
    const entries = backendLog().since();
    const tampered = [entries[0], entries[1], { ...entries[2], detail: { ...entries[2].detail, amountMinor: '1' } }];
    const kv = memoryKv();
    const alert = vi.fn(async () => {});

    const run = () => runDirectDebitMandateAudit({ EDGE_CACHE: kv }, { fetchPage: pager(tampered), alert, now: () => T, log: () => {} });
    expect(await run()).toMatchObject({ ok: false, checkpointSeq: 1, counts: { chain_broken: 1 } });
    expect(await run()).toMatchObject({ ok: false, checkpointSeq: 1 });
    expect(alert).toHaveBeenCalledTimes(2);
  });

  it('detects a backend head that the served entries do not lead to', async () => {
    const entries = backendLog().since();
    const result = await runDirectDebitMandateAudit({}, { fetchPage: pager(entries, 'f'.repeat(64)), now: () => T, log: () => {} });
    expect(result.ok).toBe(false);
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: 'chain_broken', message: 'backend head does not match the verified chain' }));
  });

  it('calls the backend audit feed with an edge service token scope', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ data: { entries: [], head: AUDIT_GENESIS_HASH, size: 0 } }),
    );
    try {
      const result = await runDirectDebitMandateAudit({ API_BASE_URL: 'https://api.test' }, { now: () => T, log: () => {} });
      expect(result).toMatchObject({ ok: true, fetched: 0 });
      expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.test/api/v1/direct-debit/audit?after=-1&limit=500');
    } finally {
      fetchMock.mockRestore();
    }
  });
});
