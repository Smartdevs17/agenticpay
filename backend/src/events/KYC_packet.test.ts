import { describe, expect, it } from 'vitest';
import {
  InMemoryKycPacketRepository,
  KycPacketPersistenceError,
  KycPacketService,
  type KycPacketRepository,
} from '../lib/KYC_packet.js';
import { createKycPacketEvents } from '../lib/kycEvents.js';
import {
  InMemoryKycPacketProgressStore,
  KycPacketProgressTracker,
  KycProgressError,
  type KycPacketProgress,
} from './KYC_packet.js';

const NOW_SECONDS = 1_800_000_000;
const PASSPORT = 'a'.repeat(64);
const ADDRESS = 'b'.repeat(64);
const PASSPORT_RETAKE = 'c'.repeat(64);

const start = {
  packetId: 'pkt_1',
  customerId: 'cust_1',
  provider: 'idv_provider',
  jurisdiction: 'DE',
  requiredDocuments: ['passport', 'proof_of_address'],
};

function setup(options: { repository?: KycPacketRepository; store?: InMemoryKycPacketProgressStore; resumeWindowSeconds?: number } = {}) {
  let nowSeconds = NOW_SECONDS;
  const lines: string[] = [];
  const events = createKycPacketEvents((line) => lines.push(line));
  const repository = options.repository ?? new InMemoryKycPacketRepository();
  const store = options.store ?? new InMemoryKycPacketProgressStore();
  const now = () => nowSeconds * 1000;
  const service = new KycPacketService(repository, { now, events });
  const tracker = new KycPacketProgressTracker(store, service, {
    now,
    events,
    ...(options.resumeWindowSeconds ? { resumeWindowSeconds: options.resumeWindowSeconds } : {}),
  });
  return {
    tracker,
    service,
    repository,
    store,
    events,
    lines,
    advance(seconds: number) {
      nowSeconds += seconds;
    },
  };
}

async function expectProgressError(promise: Promise<unknown>, code: string, details?: Record<string, unknown>) {
  const error = await promise.then(
    () => null,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(KycProgressError);
  expect((error as KycProgressError).code).toBe(code);
  if (details) expect((error as KycProgressError).details).toMatchObject(details);
}

describe('KYC packet resumable progress', () => {
  it('collects documents step by step, resumes from the checkpoint and creates the packet', async () => {
    const { tracker, service, events, lines } = setup();
    expect(await tracker.start(start)).toMatchObject({
      status: 'collecting',
      nextSequence: 1,
      collected: [],
      missing: ['passport', 'proof_of_address'],
      ready: false,
    });

    await tracker.recordDocument('pkt_1', { sequence: 1, type: 'passport', sha256: PASSPORT, provider: 'idv_provider' });

    // The customer drops off; a new session asks where to continue.
    const resumed = await tracker.resume('pkt_1');
    expect(resumed).toMatchObject({ nextSequence: 2, collected: ['passport'], missing: ['proof_of_address'] });

    const step = await tracker.recordDocument('pkt_1', {
      sequence: resumed.nextSequence,
      type: 'proof_of_address',
      sha256: ADDRESS,
      provider: 'idv_provider',
    });
    expect(step).toMatchObject({ duplicate: false, checkpoint: { ready: true, missing: [], nextSequence: 3 } });

    const completion = await tracker.complete('pkt_1', { provider: 'idv_provider' });
    expect(completion.alreadyCompleted).toBe(false);
    expect(completion.checkpoint.status).toBe('submitted');
    expect(completion.packet).toMatchObject({ packetId: 'pkt_1', status: 'received', jurisdiction: 'DE' });
    expect((await service.get('pkt_1'))?.documents).toEqual([
      { type: 'passport', sha256: PASSPORT },
      { type: 'proof_of_address', sha256: ADDRESS },
    ]);

    expect(events.snapshot()).toMatchObject({
      'kyc_packet.progress_started': 1,
      'kyc_packet.progress_step_recorded': 2,
      'kyc_packet.progress_resumed': 1,
      'kyc_packet.progress_completed': 1,
      'kyc_packet.received': 1,
    });
    // Hashes and counts only; no document values in the log lines.
    expect(lines.every((line) => !line.includes(PASSPORT))).toBe(true);
  });

  it('treats a repeated start with the same identity as a resume and refuses a different one', async () => {
    const { tracker } = setup();
    await tracker.start(start);
    await tracker.recordDocument('pkt_1', { sequence: 1, type: 'passport', sha256: PASSPORT, provider: 'idv_provider' });

    expect(await tracker.start({ ...start, requiredDocuments: ['proof_of_address', 'passport'] })).toMatchObject({ nextSequence: 2 });
    await expectProgressError(tracker.start({ ...start, customerId: 'cust_2' }), 'PROGRESS_EXISTS');
  });

  it('acknowledges replayed steps, refuses gaps with the resume point and rejects conflicting replays', async () => {
    const { tracker, events } = setup();
    await tracker.start(start);
    const step1 = { sequence: 1, type: 'passport', sha256: PASSPORT, provider: 'idv_provider' };
    await tracker.recordDocument('pkt_1', step1);

    expect(await tracker.recordDocument('pkt_1', step1)).toMatchObject({ duplicate: true, checkpoint: { nextSequence: 2 } });
    await expectProgressError(
      tracker.recordDocument('pkt_1', { sequence: 3, type: 'proof_of_address', sha256: ADDRESS, provider: 'idv_provider' }),
      'OUT_OF_ORDER',
      { nextSequence: 2 },
    );
    await expectProgressError(tracker.recordDocument('pkt_1', { ...step1, sha256: ADDRESS }), 'STEP_CONFLICT');
    expect(events.snapshot()).toMatchObject({
      'kyc_packet.progress_step_duplicate': 1,
      'kyc_packet.progress_step_rejected.out_of_order': 1,
      'kyc_packet.progress_step_rejected.step_conflict': 1,
    });
  });

  it('uses the latest upload when a document type is sent again', async () => {
    const { tracker, service } = setup();
    await tracker.start(start);
    await tracker.recordDocument('pkt_1', { sequence: 1, type: 'passport', sha256: PASSPORT, provider: 'idv_provider' });
    await tracker.recordDocument('pkt_1', { sequence: 2, type: 'passport', sha256: PASSPORT_RETAKE, provider: 'idv_provider' });
    await tracker.recordDocument('pkt_1', { sequence: 3, type: 'proof_of_address', sha256: ADDRESS, provider: 'idv_provider' });
    await tracker.complete('pkt_1', { provider: 'idv_provider' });
    expect((await service.get('pkt_1'))?.documents).toContainEqual({ type: 'passport', sha256: PASSPORT_RETAKE });
  });

  it('only lets the starting provider add steps or complete, and refuses undeclared documents', async () => {
    const { tracker } = setup();
    await tracker.start(start);
    await expectProgressError(
      tracker.recordDocument('pkt_1', { sequence: 1, type: 'passport', sha256: PASSPORT, provider: 'other_provider' }),
      'PROVIDER_MISMATCH',
    );
    await expectProgressError(
      tracker.recordDocument('pkt_1', { sequence: 1, type: 'selfie', sha256: PASSPORT, provider: 'idv_provider' }),
      'INVALID_STEP',
    );
    await expectProgressError(tracker.complete('pkt_1', { provider: 'other_provider' }), 'PROVIDER_MISMATCH');
  });

  it('refuses to complete with missing documents and reports what is missing', async () => {
    const { tracker, service } = setup();
    await tracker.start(start);
    await tracker.recordDocument('pkt_1', { sequence: 1, type: 'passport', sha256: PASSPORT, provider: 'idv_provider' });
    await expectProgressError(tracker.complete('pkt_1', { provider: 'idv_provider' }), 'INCOMPLETE', {
      missing: ['proof_of_address'],
      nextSequence: 2,
    });
    expect(await service.get('pkt_1')).toBeNull();
  });

  it('is idempotent when completion is retried, including after a crash between the two writes', async () => {
    const store = new InMemoryKycPacketProgressStore();
    const { tracker, service } = setup({ store });
    await tracker.start(start);
    await tracker.recordDocument('pkt_1', { sequence: 1, type: 'passport', sha256: PASSPORT, provider: 'idv_provider' });
    await tracker.recordDocument('pkt_1', { sequence: 2, type: 'proof_of_address', sha256: ADDRESS, provider: 'idv_provider' });

    // Simulate a crash: the packet is created, but closing the progress record fails once.
    const originalSave = store.save.bind(store);
    let failNextSubmittedSave = true;
    store.save = async (progress: KycPacketProgress, expected: number | null) => {
      if (progress.status === 'submitted' && failNextSubmittedSave) {
        failNextSubmittedSave = false;
        throw new Error('connection reset');
      }
      return originalSave(progress, expected);
    };
    await expect(tracker.complete('pkt_1', { provider: 'idv_provider' })).rejects.toThrow('connection reset');
    expect((await service.get('pkt_1'))?.status).toBe('received');

    const retried = await tracker.complete('pkt_1', { provider: 'idv_provider' });
    expect(retried).toMatchObject({ alreadyCompleted: true, checkpoint: { status: 'submitted' } });
    const again = await tracker.complete('pkt_1', { provider: 'idv_provider' });
    expect(again.alreadyCompleted).toBe(true);
    expect((await service.get('pkt_1'))?.version).toBe(1);
  });

  it('re-applies a step after a concurrent write and gives up after the retry budget', async () => {
    const store = new InMemoryKycPacketProgressStore();
    const { tracker, events } = setup({ store });
    await tracker.start(start);

    const originalSave = store.save.bind(store);
    let conflicts = 1;
    store.save = async (progress: KycPacketProgress, expected: number | null) => {
      if (conflicts > 0) {
        conflicts -= 1;
        throw new KycPacketPersistenceError('CONFLICT', 'simulated concurrent write');
      }
      return originalSave(progress, expected);
    };
    const result = await tracker.recordDocument('pkt_1', { sequence: 1, type: 'passport', sha256: PASSPORT, provider: 'idv_provider' });
    expect(result.checkpoint.nextSequence).toBe(2);
    expect(events.snapshot()['kyc_packet.progress_conflict_retried']).toBe(1);

    conflicts = 100;
    await expectProgressError(
      tracker.recordDocument('pkt_1', { sequence: 2, type: 'proof_of_address', sha256: ADDRESS, provider: 'idv_provider' }),
      'CONFLICT',
    );
  });

  it('abandons progress after the resume window but still acknowledges replays', async () => {
    const { tracker, advance, events } = setup({ resumeWindowSeconds: 60 });
    await tracker.start(start);
    const step1 = { sequence: 1, type: 'passport', sha256: PASSPORT, provider: 'idv_provider' };
    await tracker.recordDocument('pkt_1', step1);
    advance(61);

    expect(await tracker.checkpoint('pkt_1')).toMatchObject({ status: 'abandoned' });
    expect(await tracker.recordDocument('pkt_1', step1)).toMatchObject({ duplicate: true });
    await expectProgressError(
      tracker.recordDocument('pkt_1', { sequence: 2, type: 'proof_of_address', sha256: ADDRESS, provider: 'idv_provider' }),
      'PROGRESS_EXPIRED',
    );
    await expectProgressError(tracker.complete('pkt_1', { provider: 'idv_provider' }), 'PROGRESS_EXPIRED');
    expect(events.snapshot()['kyc_packet.progress_abandoned']).toBe(1);
  });

  it('validates input and refuses to start progress for an already submitted packet', async () => {
    const { tracker, service } = setup();
    await expectProgressError(tracker.start({ ...start, requiredDocuments: [] }), 'INVALID_PROGRESS');
    await expectProgressError(tracker.start({ ...start, requiredDocuments: ['passport', 'passport'] }), 'INVALID_PROGRESS');
    await expectProgressError(tracker.start({ ...start, jurisdiction: 'de' }), 'INVALID_PROGRESS');
    await expectProgressError(tracker.resume('pkt_missing'), 'PROGRESS_NOT_FOUND');
    await expectProgressError(
      tracker.recordDocument('pkt_1', { sequence: 0, type: 'passport', sha256: PASSPORT, provider: 'idv_provider' }),
      'INVALID_STEP',
    );

    await service.receivePacket({
      packetId: 'pkt_direct',
      customerId: 'cust_9',
      provider: 'idv_provider',
      jurisdiction: 'US',
      documents: [{ type: 'passport', sha256: PASSPORT }],
    });
    await expectProgressError(tracker.start({ ...start, packetId: 'pkt_direct' }), 'PROGRESS_EXISTS');
  });
});
