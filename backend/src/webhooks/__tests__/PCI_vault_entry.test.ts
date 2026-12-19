import { describe, expect, it } from 'vitest';
import {
  PCI_VAULT_SIGNATURE_HEADER,
  PciVaultWebhookReceiver,
  findSensitiveField,
  signPciVaultPayload,
} from '../PCI_vault_entry.js';

const SECRET = 's'.repeat(40);
const NOW = 1_800_000_000_000;

function receiver() {
  const lines: string[] = [];
  const receiverInstance = new PciVaultWebhookReceiver({
    secrets: [SECRET],
    now: () => NOW,
    log: (line) => lines.push(line),
  });
  return { receiverInstance, lines };
}

let nextId = 1;
function delivery(event: Record<string, unknown>, options: { secret?: string; timestamp?: number; id?: string } = {}) {
  const payload = { id: options.id ?? `evt_${nextId++}`, ...event };
  const raw = JSON.stringify(payload);
  const header = signPciVaultPayload(options.secret ?? SECRET, raw, options.timestamp ?? Math.floor(NOW / 1000));
  return { raw, header };
}

describe('PCI vault entry webhook receiver', () => {
  it('accepts a signed token.created event and is idempotent per event id', () => {
    const { receiverInstance, lines } = receiver();
    const body = delivery({
      type: 'vault.token.created',
      data: { tokenId: 'tok_1', kind: 'card', brand: 'Visa', last4: '4242', customerId: 'cust_1' },
    }, { id: 'evt_1' });

    const first = receiverInstance.handle(body.raw, body.header);
    expect(first).toEqual({ status: 200, body: { data: { tokenId: 'tok_1', status: 'active' } } });
    expect(receiverInstance.getToken('tok_1')).toMatchObject({ tokenId: 'tok_1', last4: '4242', status: 'active' });

    const replay = receiverInstance.handle(body.raw, body.header);
    expect(replay).toMatchObject({ status: 200, duplicate: true });
    expect(receiverInstance.metrics.duplicates).toBe(1);
    expect(JSON.parse(lines[0])).toMatchObject({ event: 'pci_vault_entry.applied', type: 'vault.token.created' });
  });

  it('revokes a token and returns 404 for unknown tokens', () => {
    const { receiverInstance } = receiver();
    const created = delivery({
      type: 'vault.token.created',
      data: { tokenId: 'tok_9', kind: 'bank_account', last4: '6789', customerId: 'cust_9' },
    });
    receiverInstance.handle(created.raw, created.header);

    const revoked = delivery({ type: 'vault.token.revoked', data: { tokenId: 'tok_9', reason: 'customer_request' } });
    expect(receiverInstance.handle(revoked.raw, revoked.header).status).toBe(200);
    expect(receiverInstance.getToken('tok_9')).toMatchObject({ status: 'revoked', revokeReason: 'customer_request' });

    const missing = delivery({ type: 'vault.token.revoked', data: { tokenId: 'tok_missing' } });
    expect(receiverInstance.handle(missing.raw, missing.header)).toMatchObject({ status: 404, body: { error: { code: 'TOKEN_NOT_FOUND' } } });
  });

  it('refuses raw card or account fields at any depth', () => {
    const { receiverInstance } = receiver();
    expect(findSensitiveField({ nested: { pan: '4242424242424242' } })).toBe('nested.pan');
    expect(findSensitiveField({ card: { card_number: '4242' } })).toBe('card.card_number');
    expect(findSensitiveField({ last4: '4242', kind: 'card' })).toBeNull();

    const body = delivery({
      type: 'vault.token.created',
      data: { tokenId: 'tok_2', kind: 'card', last4: '4242', customerId: 'cust_1', pan: '4242424242424242' },
    });
    const result = receiverInstance.handle(body.raw, body.header);
    expect(result).toMatchObject({ status: 422, body: { error: { code: 'SENSITIVE_FIELD_REJECTED', field: 'pan' } } });
    expect(receiverInstance.getToken('tok_2')).toBeUndefined();
  });

  it('rejects bad signatures, stale timestamps and unconfigured receivers', () => {
    const { receiverInstance } = receiver();
    const bad = delivery({ type: 'vault.token.revoked', data: { tokenId: 'tok_1' } }, { secret: 'x'.repeat(40) });
    expect(receiverInstance.handle(bad.raw, bad.header).status).toBe(401);

    const stale = delivery({ type: 'vault.token.revoked', data: { tokenId: 'tok_1' } }, { timestamp: Math.floor(NOW / 1000) - 1000 });
    expect(receiverInstance.handle(stale.raw, stale.header)).toMatchObject({ status: 401, body: { error: { code: 'INVALID_SIGNATURE' } } });

    const unconfigured = new PciVaultWebhookReceiver({ secrets: [], now: () => NOW, log: () => {} });
    const valid = delivery({ type: 'vault.token.revoked', data: { tokenId: 'tok_1' } });
    expect(unconfigured.handle(valid.raw, valid.header).status).toBe(503);
    expect(PCI_VAULT_SIGNATURE_HEADER).toBe('x-pci-vault-signature');
  });

  it('dispatches custom event strategies registered later', () => {
    const { receiverInstance } = receiver();
    receiverInstance.registerStrategy({
      type: 'vault.token.touched',
      apply: (event) => ({ status: 200, body: { data: { tokenId: String(event.data.tokenId) } } }),
    });
    const body = delivery({ type: 'vault.token.touched', data: { tokenId: 'tok_3' } });
    expect(receiverInstance.handle(body.raw, body.header)).toEqual({ status: 200, body: { data: { tokenId: 'tok_3' } } });
  });
});
