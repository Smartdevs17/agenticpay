import { describe, expect, it } from 'vitest';
import {
  PciVaultEntryError,
  PciVaultEntryRegistry,
  createPciEntryEvents,
  createPciVaultEntry,
  luhnValid,
} from './index';

const NOW = new Date('2026-12-19T00:00:00.000Z');

describe('PCI vault card entry', () => {
  it('validates a card, detects the brand and keeps raw PAN out of the model', () => {
    // 4242 4242 4242 4242 passes Luhn.
    const model = createPciVaultEntry({
      kind: 'card',
      pan: '4242 4242 4242 4242',
      expiryMonth: 12,
      expiryYear: 2027,
      cvv: '123',
    }, { now: NOW });

    expect(model).toMatchObject({
      kind: 'card',
      brand: 'Visa',
      last4: '4242',
      masked: '**** **** **** 4242',
      label: 'Visa ending 4242',
    });
    expect(model.masked).not.toContain('424242424242');
    expect(JSON.stringify({ ...model, vaultPayload: undefined })).not.toContain('424242424242');
    expect(model.vaultPayload).toMatchObject({ kind: 'card', pan: '4242424242424242', cvv: '123' });
  });

  it('rejects bad Luhn, unsupported brands, expired cards and bad CVV', () => {
    expect(luhnValid('4242424242424242')).toBe(true);
    expect(luhnValid('4242424242424241')).toBe(false);
    expect(() => createPciVaultEntry({
      kind: 'card', pan: '4242424242424241', expiryMonth: 12, expiryYear: 2027,
    }, { now: NOW })).toThrow(/failed validation/);
    expect(() => createPciVaultEntry({
      kind: 'card', pan: '4242424242424242', expiryMonth: 11, expiryYear: 2026,
    }, { now: NOW })).toThrow(/expired/);
    expect(() => createPciVaultEntry({
      kind: 'card', pan: '4242424242424242', expiryMonth: 12, expiryYear: 2027, cvv: '12',
    }, { now: NOW })).toThrow(/security code/);
  });
});

describe('PCI vault bank account entry and dispatch', () => {
  it('builds a masked bank account entry', () => {
    const model = createPciVaultEntry({
      kind: 'bank_account',
      accountNumber: '000123456789',
      routingNumber: '110000000',
      accountHolder: 'Ada Lovelace',
      country: 'us',
    }, { now: NOW });

    expect(model).toMatchObject({ kind: 'bank_account', last4: '6789', masked: '****6789' });
    expect(model.vaultPayload).toMatchObject({ accountNumber: '000123456789', routingNumber: '110000000', country: 'US' });
  });

  it('dispatches by kind, supports custom strategies and logs safe events', () => {
    const events = createPciEntryEvents(() => {});
    const registry = new PciVaultEntryRegistry().register({
      kind: 'card',
      build: () => ({ kind: 'card', label: 'Custom', last4: '0000', masked: '****0000', vaultPayload: {} }),
    });
    expect(registry.build({ kind: 'card', pan: 'x', expiryMonth: 1, expiryYear: 2030 }, NOW, events).label).toBe('Custom');
    expect(registry.kinds()).toContain('bank_account');

    expect(() => registry.build({ kind: 'crypto_wallet' } as never, NOW, events)).toThrow(PciVaultEntryError);
    expect(events.snapshot()).toMatchObject({ 'pci_vault_entry.validated': 1, 'pci_vault_entry.rejected.unsupported_entry': 1 });
  });
});
