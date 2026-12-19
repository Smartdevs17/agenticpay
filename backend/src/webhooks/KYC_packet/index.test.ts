import { describe, expect, it } from 'vitest';
import { createKycPacketEvents } from '../../lib/kycEvents.js';
import {
  KYC_PACKET_SIGNATURE_HEADER,
  KycPacketWebhook,
  findKycSensitiveField,
  signKycPacketPayload,
  verifyKycPacketSignature,
} from './index.js';

const SECRET = 'k'.repeat(40);
const NOW = 1_800_000_000_000;
const SHA = 'b'.repeat(64);

let nextId = 1;
function delivery(type: string, data: Record<string, unknown>, options: { secret?: string; id?: string; timestamp?: number } = {}) {
  const payload = JSON.stringify({ id: options.id ?? `evt_${nextId++}`, type, data });
  const signature = signKycPacketPayload(options.secret ?? SECRET, payload, options.timestamp ?? Math.floor(NOW / 1000));
  return { payload, signature };
}

function receiver() {
  const lines: string[] = [];
  const events = createKycPacketEvents((line) => lines.push(line));
  const webhook = new KycPacketWebhook({
    secrets: [SECRET],
    now: () => NOW,
    events,
  });
  return { webhook, lines, events };
}

describe('KYC packet webhook', () => {
  it('accepts a signed submission, dispatches a decision and deduplicates event ids', async () => {
    const { webhook, lines, events } = receiver();
    const submitted = delivery('kyc.packet.submitted', {
      packetId: 'pkt_1',
      customerId: 'cust_1',
      provider: 'idv_provider',
      jurisdiction: 'DE',
      documents: [{ type: 'passport', sha256: SHA }],
    }, { id: 'evt_submit' });

    const first = await webhook.handle(submitted.payload, submitted.signature);
    expect(first).toEqual({ status: 200, body: { data: { packetId: 'pkt_1', status: 'received' } } });
    const replay = await webhook.handle(submitted.payload, submitted.signature);
    expect(replay).toMatchObject({ status: 200, duplicate: true });

    const decided = delivery('kyc.packet.decided', {
      packetId: 'pkt_1',
      decision: 'verified',
      reviewerId: 'ops_7',
    });
    expect(await webhook.handle(decided.payload, decided.signature)).toEqual({
      status: 200,
      body: { data: { packetId: 'pkt_1', status: 'verified' } },
    });
    expect(lines.some((line) => line.includes('"event":"kyc_packet.webhook_applied"'))).toBe(true);
    expect(events.snapshot()).toMatchObject({ 'kyc_packet.received': 1, 'kyc_packet.webhook_duplicate': 1 });
  });

  it('refuses raw identity values and document bytes at any depth', async () => {
    const { webhook } = receiver();
    expect(findKycSensitiveField({ nested: { passport_number: 'X123' } })).toBe('nested.passport_number');
    expect(findKycSensitiveField({ documents: [{ type: 'passport', sha256: SHA }] })).toBeNull();

    const body = delivery('kyc.packet.submitted', {
      packetId: 'pkt_2',
      customerId: 'cust_2',
      provider: 'idv_provider',
      jurisdiction: 'US',
      documents: [{ type: 'passport', sha256: SHA }],
      ssn: '123-45-6789',
    });
    const result = await webhook.handle(body.payload, body.signature);
    expect(result).toMatchObject({ status: 422, body: { error: { code: 'SENSITIVE_FIELD_REJECTED', field: 'ssn' } } });
  });

  it('rejects bad, stale and missing signatures', async () => {
    const { webhook } = receiver();
    const body = delivery('kyc.packet.decided', { packetId: 'pkt_1' }, { secret: 'x'.repeat(40) });
    expect((await webhook.handle(body.payload, body.signature)).status).toBe(401);

    const stale = delivery('kyc.packet.decided', { packetId: 'pkt_1' }, { timestamp: Math.floor(NOW / 1000) - 1000 });
    expect((await webhook.handle(stale.payload, stale.signature)).status).toBe(401);

    const unconfigured = new KycPacketWebhook({ secrets: [], now: () => NOW, events: createKycPacketEvents(() => {}) });
    const valid = delivery('kyc.packet.decided', { packetId: 'pkt_1' });
    expect((await unconfigured.handle(valid.payload, valid.signature)).status).toBe(503);
    expect(KYC_PACKET_SIGNATURE_HEADER).toBe('x-kyc-packet-signature');
    expect(verifyKycPacketSignature(valid.signature, valid.payload, [SECRET], Math.floor(NOW / 1000)).ok).toBe(true);
  });

  it('maps service errors and supports custom strategies', async () => {
    const { webhook } = receiver();
    const missing = delivery('kyc.packet.decided', { packetId: 'pkt_missing', decision: 'verified', reviewerId: 'ops_1' });
    expect(await webhook.handle(missing.payload, missing.signature)).toMatchObject({ status: 404, body: { error: { code: 'PACKET_NOT_FOUND' } } });

    webhook.registerStrategy({
      type: 'kyc.packet.touched',
      handle: async (data) => ({ status: 200, body: { data: { packetId: String(data.packetId) } } }),
    });
    const touched = delivery('kyc.packet.touched', { packetId: 'pkt_3' });
    expect(await webhook.handle(touched.payload, touched.signature)).toEqual({ status: 200, body: { data: { packetId: 'pkt_3' } } });

    const unknown = delivery('kyc.packet.unknown', {});
    expect((await webhook.handle(unknown.payload, unknown.signature)).status).toBe(400);
  });
});
