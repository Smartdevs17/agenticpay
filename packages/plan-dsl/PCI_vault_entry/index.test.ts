import { describe, expect, it } from 'vitest';
import {
  PCI_VAULT_ENTRY_FLAG,
  PciVaultPlanError,
  evaluatePciVaultEntryPlan,
  hashTenantBucket,
  parsePciVaultEntryPlan,
  pciVaultPlanDigest,
  validatePciVaultTokenInput,
} from './index.js';

describe('packages/plan-dsl/PCI_vault_entry (#1736)', () => {
  it('parses rollout plans, evaluates allow/deny/percentage/kind rules deterministically, and hashes canonically', () => {
    const plan = parsePciVaultEntryPlan(`
      # Staged PCI vault entry rollout
      flag pci-vault-entry
      rollout percentage=20
      allow tenant=merch_beta
      deny tenant=merch_blocked
      allow_kinds card
      max_tokens_per_customer 5
    `);

    expect(plan.flagName).toBe(PCI_VAULT_ENTRY_FLAG);
    expect(plan.mode).toBe('percentage');
    expect(plan.percentage).toBe(20);
    expect(plan.maxTokensPerCustomer).toBe(5);
    expect(pciVaultPlanDigest(plan)).toMatch(/^[0-9a-f]{64}$/);

    // Allowlisted tenant succeeds for allowed kind, denied for disallowed kind
    expect(evaluatePciVaultEntryPlan(plan, { tenantId: 'merch_beta', kind: 'card' })).toMatchObject({
      allowed: true,
      reason: 'allowlisted',
    });
    expect(evaluatePciVaultEntryPlan(plan, { tenantId: 'merch_beta', kind: 'bank_account' })).toMatchObject({
      allowed: false,
      reason: 'kind_not_allowed',
    });

    // Denied tenant is always blocked even if bucket < percentage
    expect(evaluatePciVaultEntryPlan(plan, { tenantId: 'merch_blocked', kind: 'card' })).toMatchObject({
      allowed: false,
      reason: 'tenant_denied',
    });

    // Consistent bucket evaluation
    const b1 = hashTenantBucket('merch_stable_1');
    const b2 = hashTenantBucket('merch_stable_1');
    expect(b1).toBe(b2);
    expect(evaluatePciVaultEntryPlan(plan, { tenantId: 'merch_stable_1', kind: 'card' }).allowed).toBe(b1 < 20);
  });

  it('defaults to fail-closed disabled mode and rejects invalid syntax or raw PCI sensitive fields', () => {
    const empty = parsePciVaultEntryPlan('# empty plan defaults off');
    expect(empty.mode).toBe('disabled');
    expect(evaluatePciVaultEntryPlan(empty, { tenantId: 'merch_1' })).toMatchObject({
      allowed: false,
      reason: 'flag_disabled',
    });

    expect(() => parsePciVaultEntryPlan('flag other-flag')).toThrow(PciVaultPlanError);
    expect(() => parsePciVaultEntryPlan('rollout percentage=150')).toThrow(PciVaultPlanError);
    expect(() => parsePciVaultEntryPlan('max_tokens_per_customer 0')).toThrow(PciVaultPlanError);

    expect(() =>
      validatePciVaultTokenInput({
        tokenId: 'tok_1',
        tenantId: 'merch_1',
        customerId: 'cust_1',
        kind: 'card',
        last4: '4242',
        metadata: { nested: { pan: '4242424242424242' } },
      }),
    ).toThrowError(expect.objectContaining({ code: 'SENSITIVE_FIELD_REJECTED' }));
  });
});
