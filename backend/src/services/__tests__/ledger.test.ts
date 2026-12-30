import { describe, expect, it } from 'vitest';
import {
  InMemoryLedgerPersistenceAdapter,
  PersistenceError,
  type LedgerPersistenceAdapter,
} from '../../lib/persistence.js';
import {
  LedgerDomainError,
  createLedgerService,
  type LedgerServiceEvent,
  type RecordEntryInput,
} from '../ledger.js';

const T0 = Date.parse('2026-12-30T07:10:00Z');

function entryInput(overrides: Partial<RecordEntryInput> = {}): RecordEntryInput {
  return {
    tenantId: 'tenant_alpha',
    accountId: 'acct_treasury',
    direction: 'credit',
    amountMinor: '100000',
    currency: 'USDC',
    reference: 'invoice-501',
    idempotencyKey: 'entry-501',
    principalId: 'agent:billing',
    ...overrides,
  };
}

describe('LedgerService', () => {
  it('records a valid entry, handles idempotent retries, and blocks payload tampering', async () => {
    const events: LedgerServiceEvent[] = [];
    const { service } = createLedgerService({
      now: () => T0,
      onServiceEvent: (event) => events.push(event),
    });

    const first = await service.recordEntry(entryInput(), { correlationId: 'corr-1' });
    expect(first.idempotent).toBe(false);
    expect(first.entry.amountMinor).toBe('100000');

    const replay = await service.recordEntry(entryInput(), { correlationId: 'corr-2' });
    expect(replay.idempotent).toBe(true);
    expect(replay.entry.entryId).toBe(first.entry.entryId);

    await expect(
      service.recordEntry(entryInput({ amountMinor: '999999' })),
    ).rejects.toMatchObject({
      name: 'LedgerDomainError',
      code: 'IDEMPOTENCY_CONFLICT',
      existingRecordId: first.entry.entryId,
    });

    expect(events.map((e) => e.name)).toEqual([
      'ledger.entry_recorded',
      'ledger.entry_replayed',
      'ledger.persistence_failed',
    ]);
  });

  it('executes atomic double-entry transfers and computes exact BigInt balances', async () => {
    const { service } = createLedgerService({ now: () => T0 });

    await service.recordEntry(
      entryInput({
        accountId: 'acct_payer',
        direction: 'credit',
        amountMinor: '9000000000000000000',
        idempotencyKey: 'fund-payer',
      }),
    );

    const transfer = await service.recordTransfer({
      tenantId: 'tenant_alpha',
      fromAccountId: 'acct_payer',
      toAccountId: 'acct_merchant',
      amountMinor: '1250000000000000000',
      currency: 'USDC',
      reference: 'payout-77',
      idempotencyKey: 'tx-77',
      principalId: 'agent:payouts',
    });

    expect(transfer.idempotent).toBe(false);
    expect(transfer.debitEntry.direction).toBe('debit');
    expect(transfer.creditEntry.direction).toBe('credit');

    // Idempotent transfer retry returns the exact same legs without double-posting.
    const transferRetry = await service.recordTransfer({
      tenantId: 'tenant_alpha',
      fromAccountId: 'acct_payer',
      toAccountId: 'acct_merchant',
      amountMinor: '1250000000000000000',
      currency: 'USDC',
      reference: 'payout-77',
      idempotencyKey: 'tx-77',
      principalId: 'agent:payouts',
    });
    expect(transferRetry.idempotent).toBe(true);
    expect(transferRetry.debitEntry.entryId).toBe(transfer.debitEntry.entryId);
    expect(transferRetry.creditEntry.entryId).toBe(transfer.creditEntry.entryId);

    const payerBalance = await service.getAccountBalance('tenant_alpha', 'acct_payer', 'USDC');
    const merchantBalance = await service.getAccountBalance('tenant_alpha', 'acct_merchant', 'USDC');

    expect(payerBalance).toMatchObject({
      balanceMinor: '7750000000000000000',
      entryCount: 2,
    });
    expect(merchantBalance).toMatchObject({
      balanceMinor: '1250000000000000000',
      entryCount: 1,
    });
  });

  it('rejects self-transfers and invalid domain payloads before touching persistence', async () => {
    const { service } = createLedgerService();

    await expect(
      service.recordTransfer({
        tenantId: 'tenant_alpha',
        fromAccountId: 'acct_same',
        toAccountId: 'acct_same',
        amountMinor: '100',
        currency: 'USDC',
        reference: 'self',
        idempotencyKey: 'tx-self',
        principalId: 'user-1',
      }),
    ).rejects.toMatchObject({ code: 'SELF_TRANSFER' });

    const badInputs: RecordEntryInput[] = [
      entryInput({ amountMinor: '0' }),
      entryInput({ amountMinor: '9223372036854775808' }),
      entryInput({ currency: 'usdc' }),
      entryInput({ reference: 'bad\u202eref' }),
      entryInput({ direction: 'wire' as 'credit' }),
    ];

    for (const bad of badInputs) {
      await expect(service.recordEntry(bad)).rejects.toBeInstanceOf(LedgerDomainError);
    }

    expect(service.metrics()['persistence.tx_begin']).toBeUndefined();
  });

  it('preserves account balances when a transfer rolls back mid-transaction', async () => {
    const backing = new InMemoryLedgerPersistenceAdapter();
    let leg = 0;
    const partialFailAdapter: LedgerPersistenceAdapter = {
      name: 'partial-fail',
      healthCheck: () => backing.healthCheck(),
      withTransaction: (fn) =>
        backing.withTransaction((tx) =>
          fn({
            ...tx,
            appendRecord: async (draft) => {
              leg += 1;
              if (leg === 3) {
                throw new PersistenceError('UNAVAILABLE', 'disk full', { retryable: false });
              }
              return tx.appendRecord(draft);
            },
          }),
        ),
    };

    const { service } = createLedgerService({ adapter: partialFailAdapter, maxRetries: 0 });
    await service.recordEntry(entryInput({ accountId: 'acct_a', amountMinor: '500', idempotencyKey: 'seed' }));

    await expect(
      service.recordTransfer({
        tenantId: 'tenant_alpha',
        fromAccountId: 'acct_a',
        toAccountId: 'acct_b',
        amountMinor: '200',
        currency: 'USDC',
        reference: 'will-rollback',
        idempotencyKey: 'tx-fail',
        principalId: 'agent:1',
      }),
    ).rejects.toMatchObject({ code: 'PERSISTENCE_ERROR' });

    const balanceA = await service.getAccountBalance('tenant_alpha', 'acct_a', 'USDC');
    const balanceB = await service.getAccountBalance('tenant_alpha', 'acct_b', 'USDC');
    expect(balanceA.balanceMinor).toBe('500');
    expect(balanceB.balanceMinor).toBe('0');
  });

  it('supports cursor-based listing, health check, and merged metrics', async () => {
    const { service } = createLedgerService({ now: () => T0 });
    const e1 = await service.recordEntry(entryInput({ idempotencyKey: 'k1' }));
    const e2 = await service.recordEntry(entryInput({ idempotencyKey: 'k2' }));
    const e3 = await service.recordEntry(entryInput({ idempotencyKey: 'k3' }));

    const page1 = await service.listEntries({ tenantId: 'tenant_alpha', limit: 2 });
    const page2 = await service.listEntries({
      tenantId: 'tenant_alpha',
      afterSequence: page1[page1.length - 1].sequence,
      limit: 2,
    });

    expect(page1.map((e) => e.entryId)).toEqual([e1.entry.entryId, e2.entry.entryId]);
    expect(page2.map((e) => e.entryId)).toEqual([e3.entry.entryId]);

    const health = await service.healthCheck();
    expect(health.ok).toBe(true);
    const metrics = service.metrics();
    expect(metrics['ledger.entry_recorded']).toBe(3);
    expect(metrics['persistence.entry_appended']).toBe(3);
  });
});
