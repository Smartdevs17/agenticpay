import { describe, expect, it, vi } from 'vitest';
import {
  InMemoryLedgerPersistenceAdapter,
  LedgerPersistenceBoundary,
  PersistenceError,
  createLedgerStoreAdapter,
  type LedgerPersistenceAdapter,
  type LedgerRecordDraft,
  type PersistenceTelemetryEvent,
} from '../persistence.js';
import { InMemoryNonceStore, LedgerWriteService } from '../../services/ledger_write.js';

const T0 = Date.parse('2026-12-30T07:00:00Z');

function makeDraft(overrides: Partial<LedgerRecordDraft> = {}): LedgerRecordDraft {
  return {
    tenantId: 'tenant_acme',
    accountId: 'acct_operating',
    direction: 'credit',
    amountMinor: '50000',
    currency: 'USDC',
    reference: 'settlement-1001',
    idempotencyKey: 'idem-1001',
    principalId: 'svc:payments',
    payloadDigest: 'digest-1001',
    ...overrides,
  };
}

describe('LedgerPersistenceBoundary', () => {
  it('persists entries with monotonic sequences and emits commit telemetry', async () => {
    const events: PersistenceTelemetryEvent[] = [];
    const adapter = new InMemoryLedgerPersistenceAdapter();
    const boundary = new LedgerPersistenceBoundary({
      adapter,
      now: () => T0,
      onEvent: (event) => events.push(event),
    });

    const first = await boundary.persistEntry(makeDraft(), { correlationId: 'req-1' });
    const second = await boundary.persistEntry(
      makeDraft({ idempotencyKey: 'idem-1002', payloadDigest: 'digest-1002', amountMinor: '75000' }),
      { correlationId: 'req-2' },
    );

    expect(first.idempotent).toBe(false);
    expect(first.record.sequence).toBe(1);
    expect(first.record.writtenAt).toBe('2026-12-30T07:00:00.000Z');
    expect(second.record.sequence).toBe(2);
    expect(adapter.snapshot()).toHaveLength(2);
    expect(events.filter((e) => e.name === 'persistence.entry_appended')).toHaveLength(2);
    expect(boundary.metrics()['persistence.tx_commit']).toBe(2);
  });

  it('returns the existing record on idempotent retry with matching digest', async () => {
    const adapter = new InMemoryLedgerPersistenceAdapter();
    const boundary = new LedgerPersistenceBoundary({ adapter, now: () => T0 });

    const initial = await boundary.persistEntry(makeDraft());
    const retry = await boundary.persistEntry(makeDraft());

    expect(retry.idempotent).toBe(true);
    expect(retry.record).toEqual(initial.record);
    expect(adapter.snapshot()).toHaveLength(1);
    expect(boundary.metrics()['persistence.idempotency_hit']).toBe(1);
  });

  it('rejects idempotency key reuse with a mismatched payload digest', async () => {
    const adapter = new InMemoryLedgerPersistenceAdapter();
    const boundary = new LedgerPersistenceBoundary({ adapter });

    const initial = await boundary.persistEntry(makeDraft());
    await expect(
      boundary.persistEntry(makeDraft({ payloadDigest: 'tampered-digest', amountMinor: '999999' })),
    ).rejects.toMatchObject({
      name: 'PersistenceError',
      code: 'DUPLICATE_IDEMPOTENCY_KEY',
      retryable: false,
      existingRecordId: initial.record.entryId,
    });
    expect(adapter.snapshot()).toHaveLength(1);
  });

  it('rolls back an entire batch atomically when a later write fails', async () => {
    const base = new InMemoryLedgerPersistenceAdapter();
    let appends = 0;
    const failingAdapter: LedgerPersistenceAdapter = {
      name: 'faulty-in-memory',
      healthCheck: () => base.healthCheck(),
      withTransaction: (fn) =>
        base.withTransaction((tx) =>
          fn({
            ...tx,
            appendRecord: async (draft) => {
              appends += 1;
              if (appends === 2) {
                throw new PersistenceError('CONFLICT', 'simulated second-leg failure', { retryable: false });
              }
              return tx.appendRecord(draft);
            },
          }),
        ),
    };

    const boundary = new LedgerPersistenceBoundary({ adapter: failingAdapter, maxRetries: 0 });
    await expect(
      boundary.persistBatch([
        makeDraft({ idempotencyKey: 'batch:debit', direction: 'debit', payloadDigest: 'd1' }),
        makeDraft({ idempotencyKey: 'batch:credit', direction: 'credit', payloadDigest: 'd2' }),
      ]),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // First leg must have been rolled back.
    expect(base.snapshot()).toHaveLength(0);
    expect(boundary.metrics()['persistence.tx_rollback.CONFLICT']).toBe(1);
  });

  it('retries transient serialization failures up to maxRetries and succeeds', async () => {
    const base = new InMemoryLedgerPersistenceAdapter();
    const sleeps: number[] = [];
    let attempts = 0;
    const flakyAdapter: LedgerPersistenceAdapter = {
      name: 'flaky-pg',
      healthCheck: () => base.healthCheck(),
      withTransaction: async (fn) => {
        attempts += 1;
        if (attempts <= 2) {
          throw new PersistenceError('SERIALIZATION_FAILURE', 'could not serialize access', {
            retryable: true,
          });
        }
        return base.withTransaction(fn);
      },
    };

    const boundary = new LedgerPersistenceBoundary({
      adapter: flakyAdapter,
      maxRetries: 2,
      baseBackoffMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const result = await boundary.persistEntry(makeDraft());
    expect(result.idempotent).toBe(false);
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([10, 20]);
    expect(boundary.metrics()['persistence.tx_retry.SERIALIZATION_FAILURE']).toBe(2);
    expect(boundary.metrics()['persistence.tx_commit']).toBe(1);
  });

  it('rejects invalid batch invariants without calling the adapter', async () => {
    const withTransaction = vi.fn();
    const adapter: LedgerPersistenceAdapter = {
      name: 'spy',
      withTransaction,
      healthCheck: async () => ({ ok: true }),
    };
    const boundary = new LedgerPersistenceBoundary({ adapter });

    await expect(boundary.persistBatch([])).rejects.toMatchObject({ code: 'INVARIANT_VIOLATION' });
    await expect(
      boundary.persistBatch([
        makeDraft({ tenantId: 'tenant_a', idempotencyKey: 'k1' }),
        makeDraft({ tenantId: 'tenant_b', idempotencyKey: 'k2' }),
      ]),
    ).rejects.toMatchObject({ code: 'INVARIANT_VIOLATION' });
    await expect(
      boundary.persistBatch([
        makeDraft({ idempotencyKey: 'same-key' }),
        makeDraft({ idempotencyKey: 'same-key' }),
      ]),
    ).rejects.toMatchObject({ code: 'INVARIANT_VIOLATION' });

    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('isolates telemetry sink errors and reports adapter health', async () => {
    const adapter = new InMemoryLedgerPersistenceAdapter();
    const boundary = new LedgerPersistenceBoundary({
      adapter,
      onEvent: () => {
        throw new Error('metrics exporter unreachable');
      },
    });

    await expect(boundary.persistEntry(makeDraft())).resolves.toMatchObject({ idempotent: false });
    const health = await boundary.healthCheck();
    expect(health).toMatchObject({ ok: true, adapter: 'in-memory', details: 'entries=1' });
  });

  it('bridges LedgerWriteService into LedgerPersistenceBoundary via createLedgerStoreAdapter', async () => {
    const adapter = new InMemoryLedgerPersistenceAdapter();
    const boundary = new LedgerPersistenceBoundary({ adapter, now: () => T0 });
    const ledgerWriteService = new LedgerWriteService({
      nonces: new InMemoryNonceStore(),
      ledger: createLedgerStoreAdapter(boundary, { defaultTenantId: 'tenant_bridge' }),
      now: () => T0,
    });

    const { nonce } = await ledgerWriteService.issueNonce('user-42');
    const written = await ledgerWriteService.write('user-42', {
      nonce,
      accountId: 'acct_merchant-9',
      direction: 'credit',
      amountMinor: '250000',
      currency: 'USDC',
      reference: 'INV-9001',
    });

    const persisted = await boundary.findByEntryId(written.entryId);
    expect(persisted).not.toBeNull();
    expect(persisted).toMatchObject({
      entryId: written.entryId,
      tenantId: 'tenant_bridge',
      accountId: 'acct_merchant-9',
      amountMinor: '250000',
      idempotencyKey: `nonce:${nonce}`,
      principalId: 'user-42',
    });
  });
});
