import { describe, expect, it } from 'vitest';
import {
  InMemoryKycPacketRepository,
  KycPacketError,
  KycPacketPersistenceError,
  KycPacketService,
  validateKycPacketInput,
} from './KYC_packet.js';
import { createKycPacketEvents } from './kycEvents.js';

const SHA = 'a'.repeat(64);
const NOW = 1_800_000_000;
const baseInput = {
  packetId: 'pkt_1',
  customerId: 'cust_1',
  provider: 'idv_provider',
  jurisdiction: 'US-CA',
  documents: [{ type: 'passport' as const, sha256: SHA }],
};

function setup() {
  const lines: string[] = [];
  const events = createKycPacketEvents((line) => lines.push(line));
  const repository = new InMemoryKycPacketRepository();
  const service = new KycPacketService(repository, { now: () => NOW * 1000, events });
  return { lines, events, repository, service };
}

describe('KYC packet service', () => {
  it('receives a packet and advances it through the state machine', async () => {
    const { service, repository, events } = setup();
    const packet = await service.receivePacket(baseInput);
    expect(packet).toMatchObject({ packetId: 'pkt_1', status: 'received', version: 1, submittedAt: NOW });

    const review = await service.transition('pkt_1', 'start_review', { actor: 'ops_1' });
    expect(review).toMatchObject({ status: 'under_review', version: 2 });

    const verified = await service.transition('pkt_1', 'verify', { actor: 'ops_1' });
    expect(verified).toMatchObject({ status: 'verified', version: 3, reviewedBy: 'ops_1' });
    expect((await repository.load('pkt_1'))?.status).toBe('verified');
    expect(events.snapshot()).toMatchObject({ 'kyc_packet.received': 1, 'kyc_packet.transitioned': 2 });
  });

  it('rejects illegal transitions and missing reject reasons', async () => {
    const { service } = setup();
    await service.receivePacket(baseInput);
    const verified = await service.transition('pkt_1', 'verify', { actor: 'ops_1' });
    expect(verified.status).toBe('verified');
    const second = await service.receivePacket({ ...baseInput, packetId: 'pkt_2' });
    expect(second.status).toBe('received');
    await expect(service.transition('pkt_2', 'reject', { actor: 'ops_1' })).rejects.toThrow(/reason/);
    await service.transition('pkt_2', 'reject', { actor: 'ops_1', reason: 'blurry document' });
    await expect(service.transition('pkt_2', 'verify', { actor: 'ops_1' })).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
  });

  it('fails closed on invalid input and expired packets', async () => {
    const { service } = setup();
    expect(() => validateKycPacketInput({ ...baseInput, documents: [] }, NOW)).toThrow(KycPacketError);
    expect(() => validateKycPacketInput({ ...baseInput, documents: [{ type: 'passport', sha256: 'xyz' }] }, NOW)).toThrow(/sha256/);
    expect(() => validateKycPacketInput({ ...baseInput, documents: [{ type: 'passport', sha256: SHA }, { type: 'passport', sha256: SHA }] }, NOW)).toThrow(/twice/);

    await service.receivePacket({ ...baseInput, packetId: 'pkt_exp', expiresAt: NOW - 1, submittedAt: NOW - 10 });
    await expect(service.transition('pkt_exp', 'verify', { actor: 'ops_1', nowSeconds: NOW })).rejects.toMatchObject({ code: 'PACKET_EXPIRED' });
  });

  it('detects concurrent writes at the persistence boundary', async () => {
    const { service, repository, events } = setup();
    await service.receivePacket(baseInput);

    // Another writer advances the version behind the service's back.
    const current = await repository.load('pkt_1');
    await repository.save({ ...current!, status: 'under_review', version: 2 }, 1);

    const stale = { ...(await repository.load('pkt_1'))!, version: 1 };
    await expect(repository.save(stale, 1)).rejects.toBeInstanceOf(KycPacketPersistenceError);
    await expect(service.transition('pkt_1', 'verify', { actor: 'ops_1' })).resolves.toMatchObject({ status: 'verified' });
    expect(events.snapshot()['kyc_packet.transitioned']).toBe(1);
  });
});
