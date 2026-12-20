import { describe, expect, it } from 'vitest';
// Use .ts source on purpose: a stale src/config/featureFlags.js twin shadows `.js` imports under vitest.
import { featureFlags } from '../src/config/featureFlags.ts';
import { parsePciVaultEntryPlan } from '../../packages/plan-dsl/PCI_vault_entry/index.js';
import {
  InMemoryPciVaultPrismaDelegate,
  PciVaultEntryPrismaStore,
  createPciVaultEntryEvents,
} from './PCI_vault_entry.js';

describe('backend/prisma/PCI_vault_entry behind feature flag (#1736)', () => {
  it('fails closed when pci-vault-entry flag is off, then persists, replays, enforces quota, and revokes when enabled', async () => {
    featureFlags.reset('pci-vault-entry');
    const logs: string[] = [];
    const events = createPciVaultEntryEvents((line) => logs.push(line));
    const plan = parsePciVaultEntryPlan(`
      flag pci-vault-entry
      rollout allowlist
      allow tenant=ten_beta
      allow_kinds card,bank_account
      max_tokens_per_customer 2
    `);

    const store = new PciVaultEntryPrismaStore({
      delegate: new InMemoryPciVaultPrismaDelegate(),
      flags: featureFlags,
      plan,
      events,
      now: () => new Date('2026-12-20T10:00:00.000Z'),
    });

    // Default state: runtime flag is OFF -> 403 FEATURE_DISABLED
    await expect(
      store.createEntry({
        tokenId: 'tok_1',
        tenantId: 'ten_beta',
        customerId: 'cust_1',
        kind: 'card',
        last4: '4242',
        brand: 'visa',
      }),
    ).rejects.toMatchObject({ code: 'FEATURE_DISABLED', status: 403 });

    try {
      // Enable runtime flag globally, rely on Plan DSL allowlist
      featureFlags.override('pci-vault-entry', { enabled: true });

      // Non-allowlisted tenant is still blocked by Plan DSL
      await expect(
        store.createEntry({
          tokenId: 'tok_other',
          tenantId: 'ten_not_in_plan',
          customerId: 'cust_1',
          kind: 'card',
          last4: '1111',
        }),
      ).rejects.toMatchObject({ code: 'FEATURE_DISABLED', status: 403 });

      // Allowlisted tenant succeeds with idempotency support
      const created = await store.createEntry(
        {
          tokenId: 'tok_1',
          tenantId: 'ten_beta',
          customerId: 'cust_1',
          kind: 'card',
          last4: '4242',
          brand: 'Visa',
        },
        { idempotencyKey: 'idem_tok_1', correlationId: 'trace_1' },
      );
      expect(created.replayed).toBe(false);
      expect(created.record.brand).toBe('visa');
      expect(created.record.status).toBe('active');

      // Identical idempotent replay returns cached record
      const replayed = await store.createEntry(
        {
          tokenId: 'tok_1',
          tenantId: 'ten_beta',
          customerId: 'cust_1',
          kind: 'card',
          last4: '4242',
          brand: 'visa',
        },
        { idempotencyKey: 'idem_tok_1' },
      );
      expect(replayed.replayed).toBe(true);

      // Same idempotency key with different payload -> 409 IDEMPOTENCY_CONFLICT
      await expect(
        store.createEntry(
          {
            tokenId: 'tok_1',
            tenantId: 'ten_beta',
            customerId: 'cust_1',
            kind: 'card',
            last4: '9999',
          },
          { idempotencyKey: 'idem_tok_1' },
        ),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', status: 409 });

      // Second token fills quota (max 2)
      await store.createEntry({
        tokenId: 'tok_2',
        tenantId: 'ten_beta',
        customerId: 'cust_1',
        kind: 'bank_account',
        last4: '6789',
      });

      // Third active token hits 422 QUOTA_EXCEEDED
      await expect(
        store.createEntry({
          tokenId: 'tok_3',
          tenantId: 'ten_beta',
          customerId: 'cust_1',
          kind: 'card',
          last4: '0005',
        }),
      ).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', status: 422 });

      // Revoking tok_1 frees quota and marks status revoked
      const revoked = await store.revokeEntry('ten_beta', 'tok_1', 'card_replaced', 'trace_2');
      expect(revoked.status).toBe('revoked');
      expect(revoked.revokeReason).toBe('card_replaced');

      const active = await store.listCustomerEntries('ten_beta', 'cust_1', 'active');
      expect(active.map((r) => r.tokenId)).toEqual(['tok_2']);

      // Now tok_3 succeeds
      const third = await store.createEntry({
        tokenId: 'tok_3',
        tenantId: 'ten_beta',
        customerId: 'cust_1',
        kind: 'card',
        last4: '0005',
      });
      expect(third.record.tokenId).toBe('tok_3');

      expect(events.snapshot()).toMatchObject({
        'pci_vault_entry_flag.flag_denied': 2,
        'pci_vault_entry_flag.stored': 3,
        'pci_vault_entry_flag.replayed': 1,
        'pci_vault_entry_flag.quota_exceeded': 1,
        'pci_vault_entry_flag.revoked': 1,
      });
      expect(logs.length).toBeGreaterThan(0);
    } finally {
      featureFlags.reset('pci-vault-entry');
    }
  });

  it('rejects raw sensitive PCI fields before flag or database evaluation', async () => {
    const store = new PciVaultEntryPrismaStore();
    await expect(
      store.createEntry({
        tokenId: 'tok_bad',
        tenantId: 'ten_1',
        customerId: 'cust_1',
        kind: 'card',
        last4: '4242',
        metadata: { cvv: '123' },
      }),
    ).rejects.toMatchObject({ code: 'SENSITIVE_FIELD_REJECTED', status: 422 });
  });
});
