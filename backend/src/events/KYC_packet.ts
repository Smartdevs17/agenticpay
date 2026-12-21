/**
 * Resumable KYC packet progress (#1747).
 *
 * A KYC provider rarely has every document at once: a customer uploads a
 * passport, drops off, and comes back days later with a proof of address.
 * `KycPacketProgressTracker` assembles a packet step by step and keeps a
 * checkpoint so the provider (or the app, after a crash or a lost response)
 * can resume exactly where it stopped instead of starting over.
 *
 * - `start` opens a progress record with the documents the packet needs.
 *   Starting again with the same identity is a resume, not an error.
 * - `recordDocument` applies one numbered step. Steps are applied in order:
 *   a replayed step that matches what was stored is acknowledged as a
 *   duplicate, a step that skips ahead is refused with the sequence to resume
 *   from, and a replay that disagrees with the stored step is a conflict.
 *   Uploading the same document type again replaces the earlier hash.
 * - `checkpoint` / `resume` return what is collected, what is missing and the
 *   next sequence number.
 * - `complete` hands the collected documents to `KycPacketService` once every
 *   required document is present. It is safe to retry: if the packet was
 *   already created by an earlier attempt that crashed before the progress
 *   record was updated, the existing packet is accepted when it matches.
 *
 * Like the packet itself, progress holds document hashes only, never raw
 * identity values or document bytes. Saves are optimistic (expected version);
 * on a concurrent write the operation is re-read and re-applied a bounded
 * number of times. Every outcome emits one `kyc_packet.progress_*` event.
 */
import {
  KYC_DOCUMENT_TYPES,
  KycPacketError,
  KycPacketPersistenceError,
  KycPacketService,
  type KycDocumentType,
  type KycPacket,
  type KycPacketDocument,
} from '../lib/KYC_packet.js';
import type { KycEventSink } from '../lib/kycEvents.js';

export type KycProgressStatus = 'collecting' | 'submitted' | 'abandoned';

export interface KycProgressStep extends KycPacketDocument {
  sequence: number;
  /** Unix seconds. */
  recordedAt: number;
}

export interface KycPacketProgress {
  packetId: string;
  customerId: string;
  provider: string;
  jurisdiction: string;
  requiredDocuments: KycDocumentType[];
  /** Applied steps, `steps[i].sequence === i + 1`. */
  steps: KycProgressStep[];
  status: KycProgressStatus;
  /** Unix seconds. */
  startedAt: number;
  updatedAt: number;
  /** After this the record can no longer be resumed. */
  resumableUntil: number;
  version: number;
}

export interface KycProgressCheckpoint {
  packetId: string;
  status: KycProgressStatus;
  /** Sequence number the next `recordDocument` call must use. */
  nextSequence: number;
  collected: KycDocumentType[];
  missing: KycDocumentType[];
  /** True when every required document is present. */
  ready: boolean;
  resumableUntil: number;
  version: number;
}

export type KycProgressErrorCode =
  | 'INVALID_PROGRESS'
  | 'INVALID_STEP'
  | 'PROGRESS_EXISTS'
  | 'PROGRESS_NOT_FOUND'
  | 'PROGRESS_CLOSED'
  | 'PROGRESS_EXPIRED'
  | 'PROVIDER_MISMATCH'
  | 'OUT_OF_ORDER'
  | 'STEP_CONFLICT'
  | 'INCOMPLETE'
  | 'CONFLICT';

export class KycProgressError extends Error {
  readonly code: KycProgressErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: KycProgressErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'KycProgressError';
    this.code = code;
    this.details = details;
  }
}

export interface KycPacketProgressStore {
  load(packetId: string): Promise<KycPacketProgress | null>;
  /** Save when the stored version equals `expectedVersion`; null means it must not exist yet. */
  save(progress: KycPacketProgress, expectedVersion: number | null): Promise<void>;
}

function cloneProgress(progress: KycPacketProgress): KycPacketProgress {
  return {
    ...progress,
    requiredDocuments: [...progress.requiredDocuments],
    steps: progress.steps.map((step) => ({ ...step })),
  };
}

/** In-memory store for tests and single-process deployments. */
export class InMemoryKycPacketProgressStore implements KycPacketProgressStore {
  private readonly records = new Map<string, KycPacketProgress>();

  async load(packetId: string): Promise<KycPacketProgress | null> {
    const record = this.records.get(packetId);
    return record ? cloneProgress(record) : null;
  }

  async save(progress: KycPacketProgress, expectedVersion: number | null): Promise<void> {
    const current = this.records.get(progress.packetId);
    if ((current ? current.version : null) !== expectedVersion) {
      throw new KycPacketPersistenceError('CONFLICT', `progress ${progress.packetId} changed since version ${String(expectedVersion)}`);
    }
    this.records.set(progress.packetId, cloneProgress(progress));
  }
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const COUNTRY = /^[A-Z]{2}(-[A-Z0-9]{1,3})?$/;
const SHA256 = /^[0-9a-f]{64}$/;

export const DEFAULT_KYC_RESUME_WINDOW_SECONDS = 7 * 24 * 60 * 60;
/** Re-uploads count as steps, so allow a few per document type. */
export const MAX_KYC_PROGRESS_STEPS = 50;
export const DEFAULT_KYC_PROGRESS_CONFLICT_RETRIES = 3;

export interface StartKycProgressInput {
  packetId: string;
  customerId: string;
  provider: string;
  jurisdiction: string;
  requiredDocuments: KycDocumentType[];
}

export interface RecordKycStepInput {
  sequence: number;
  type: KycDocumentType;
  sha256: string;
  /** The provider sending the step; must be the one that started the packet. */
  provider: string;
}

export interface KycProgressStepResult {
  checkpoint: KycProgressCheckpoint;
  duplicate: boolean;
}

export interface KycProgressCompletion {
  checkpoint: KycProgressCheckpoint;
  packet: KycPacket;
  /** True when this call found the work already done. */
  alreadyCompleted: boolean;
}

export interface KycPacketProgressTrackerOptions {
  now?: () => number;
  events?: KycEventSink;
  resumeWindowSeconds?: number;
  maxConflictRetries?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDocumentType(value: unknown): value is KycDocumentType {
  return typeof value === 'string' && KYC_DOCUMENT_TYPES.includes(value as KycDocumentType);
}

export function validateStartKycProgressInput(input: unknown): StartKycProgressInput {
  if (!isRecord(input)) throw new KycProgressError('INVALID_PROGRESS', 'progress must be an object');
  const { packetId, customerId, provider, jurisdiction, requiredDocuments } = input;
  if (typeof packetId !== 'string' || !ID.test(packetId)) throw new KycProgressError('INVALID_PROGRESS', 'packetId is invalid');
  if (typeof customerId !== 'string' || !ID.test(customerId)) throw new KycProgressError('INVALID_PROGRESS', 'customerId is invalid');
  if (typeof provider !== 'string' || !PROVIDER.test(provider)) throw new KycProgressError('INVALID_PROGRESS', 'provider is invalid');
  if (typeof jurisdiction !== 'string' || !COUNTRY.test(jurisdiction)) {
    throw new KycProgressError('INVALID_PROGRESS', 'jurisdiction must be an uppercase country or subdivision code');
  }
  if (!Array.isArray(requiredDocuments) || requiredDocuments.length === 0 || requiredDocuments.length > KYC_DOCUMENT_TYPES.length) {
    throw new KycProgressError('INVALID_PROGRESS', 'requiredDocuments must list at least one document type');
  }
  const required: KycDocumentType[] = [];
  for (const type of requiredDocuments) {
    if (!isDocumentType(type)) throw new KycProgressError('INVALID_PROGRESS', 'requiredDocuments contains an unsupported type');
    if (required.includes(type)) throw new KycProgressError('INVALID_PROGRESS', `document type ${type} is listed twice`);
    required.push(type);
  }
  return { packetId, customerId, provider, jurisdiction, requiredDocuments: required };
}

export function validateRecordKycStepInput(input: unknown): RecordKycStepInput {
  if (!isRecord(input)) throw new KycProgressError('INVALID_STEP', 'step must be an object');
  const { sequence, type, sha256, provider } = input;
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1 || sequence > MAX_KYC_PROGRESS_STEPS) {
    throw new KycProgressError('INVALID_STEP', `sequence must be an integer between 1 and ${MAX_KYC_PROGRESS_STEPS}`);
  }
  if (!isDocumentType(type)) throw new KycProgressError('INVALID_STEP', 'document type is not supported');
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) {
    throw new KycProgressError('INVALID_STEP', 'document sha256 must be 64 lowercase hex characters');
  }
  if (typeof provider !== 'string' || !PROVIDER.test(provider)) throw new KycProgressError('INVALID_STEP', 'provider is invalid');
  return { sequence, type, sha256, provider };
}

/** Latest hash per document type, in the order types were first collected. */
export function collectedDocuments(progress: KycPacketProgress): KycPacketDocument[] {
  const latest = new Map<KycDocumentType, string>();
  for (const step of progress.steps) latest.set(step.type, step.sha256);
  return [...latest].map(([type, sha256]) => ({ type, sha256 }));
}

export function progressCheckpoint(progress: KycPacketProgress): KycProgressCheckpoint {
  const collected = collectedDocuments(progress).map((document) => document.type);
  const missing = progress.requiredDocuments.filter((type) => !collected.includes(type));
  return {
    packetId: progress.packetId,
    status: progress.status,
    nextSequence: progress.steps.length + 1,
    collected,
    missing,
    ready: missing.length === 0,
    resumableUntil: progress.resumableUntil,
    version: progress.version,
  };
}

function sameIdentity(progress: KycPacketProgress, input: StartKycProgressInput): boolean {
  return (
    progress.customerId === input.customerId &&
    progress.provider === input.provider &&
    progress.jurisdiction === input.jurisdiction &&
    progress.requiredDocuments.length === input.requiredDocuments.length &&
    progress.requiredDocuments.every((type) => input.requiredDocuments.includes(type))
  );
}

function samePacketDocuments(packet: KycPacket, documents: readonly KycPacketDocument[]): boolean {
  if (packet.documents.length !== documents.length) return false;
  return documents.every((document) =>
    packet.documents.some((stored) => stored.type === document.type && stored.sha256 === document.sha256),
  );
}

export class KycPacketProgressTracker {
  private readonly store: KycPacketProgressStore;
  private readonly packets: KycPacketService;
  private readonly now: () => number;
  private readonly events: KycEventSink;
  private readonly resumeWindowSeconds: number;
  private readonly maxConflictRetries: number;

  constructor(store: KycPacketProgressStore, packets: KycPacketService, options: KycPacketProgressTrackerOptions = {}) {
    this.store = store;
    this.packets = packets;
    this.now = options.now ?? Date.now;
    this.events = options.events ?? { emit: () => {} };
    this.resumeWindowSeconds = options.resumeWindowSeconds ?? DEFAULT_KYC_RESUME_WINDOW_SECONDS;
    this.maxConflictRetries = options.maxConflictRetries ?? DEFAULT_KYC_PROGRESS_CONFLICT_RETRIES;
    if (!Number.isSafeInteger(this.resumeWindowSeconds) || this.resumeWindowSeconds <= 0) {
      throw new KycProgressError('INVALID_PROGRESS', 'resumeWindowSeconds must be a positive integer');
    }
  }

  private nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  /** Open a progress record, or resume the existing one when the identity matches. */
  async start(input: unknown): Promise<KycProgressCheckpoint> {
    const validated = validateStartKycProgressInput(input);
    const nowSeconds = this.nowSeconds();
    const existing = await this.store.load(validated.packetId);
    if (existing) {
      if (!sameIdentity(existing, validated)) {
        this.reject(validated.packetId, 'progress_exists');
        throw new KycProgressError('PROGRESS_EXISTS', `progress ${validated.packetId} exists with different details`);
      }
      this.events.emit({ name: 'kyc_packet.progress_resumed', packetId: existing.packetId, via: 'start' });
      return progressCheckpoint(await this.expireIfDue(existing, nowSeconds));
    }
    if (await this.packets.get(validated.packetId)) {
      this.reject(validated.packetId, 'packet_exists');
      throw new KycProgressError('PROGRESS_EXISTS', `packet ${validated.packetId} was already submitted`);
    }
    const progress: KycPacketProgress = {
      ...validated,
      steps: [],
      status: 'collecting',
      startedAt: nowSeconds,
      updatedAt: nowSeconds,
      resumableUntil: nowSeconds + this.resumeWindowSeconds,
      version: 1,
    };
    try {
      await this.store.save(progress, null);
    } catch (err) {
      if (err instanceof KycPacketPersistenceError && err.code === 'CONFLICT') {
        // A concurrent start won the race; treat it like a second start call.
        return this.start(input);
      }
      throw err;
    }
    this.events.emit({
      name: 'kyc_packet.progress_started',
      packetId: progress.packetId,
      provider: progress.provider,
      required: progress.requiredDocuments.length,
    });
    return progressCheckpoint(progress);
  }

  /** Current checkpoint, or null when no progress exists. */
  async checkpoint(packetId: string): Promise<KycProgressCheckpoint | null> {
    if (!ID.test(packetId)) throw new KycProgressError('INVALID_PROGRESS', 'packetId is invalid');
    const progress = await this.store.load(packetId);
    return progress ? progressCheckpoint(await this.expireIfDue(progress, this.nowSeconds())) : null;
  }

  /** Same as `checkpoint`, but a missing record is an error and the resume is logged. */
  async resume(packetId: string): Promise<KycProgressCheckpoint> {
    const checkpoint = await this.checkpoint(packetId);
    if (!checkpoint) throw new KycProgressError('PROGRESS_NOT_FOUND', `progress ${packetId} was not found`);
    this.events.emit({ name: 'kyc_packet.progress_resumed', packetId, via: 'resume', nextSequence: checkpoint.nextSequence });
    return checkpoint;
  }

  async recordDocument(packetId: string, input: unknown): Promise<KycProgressStepResult> {
    if (!ID.test(packetId)) throw new KycProgressError('INVALID_PROGRESS', 'packetId is invalid');
    const step = validateRecordKycStepInput(input);

    return this.withRetry(packetId, async () => {
      const nowSeconds = this.nowSeconds();
      const loaded = await this.store.load(packetId);
      if (!loaded) throw this.fail(packetId, 'PROGRESS_NOT_FOUND', `progress ${packetId} was not found`);
      if (loaded.provider !== step.provider) {
        throw this.fail(packetId, 'PROVIDER_MISMATCH', 'step was sent by a different provider');
      }

      // Replays are answered even after the record closed, so a retried step never fails.
      const stored = loaded.steps[step.sequence - 1];
      if (stored) {
        if (stored.type === step.type && stored.sha256 === step.sha256) {
          this.events.emit({ name: 'kyc_packet.progress_step_duplicate', packetId, sequence: step.sequence });
          return { checkpoint: progressCheckpoint(loaded), duplicate: true };
        }
        throw this.fail(packetId, 'STEP_CONFLICT', `step ${step.sequence} was already recorded with different content`, {
          nextSequence: loaded.steps.length + 1,
        });
      }

      const progress = await this.expireIfDue(loaded, nowSeconds);
      if (progress.status === 'abandoned') {
        throw this.fail(packetId, 'PROGRESS_EXPIRED', `progress ${packetId} can no longer be resumed`);
      }
      if (progress.status !== 'collecting') {
        throw this.fail(packetId, 'PROGRESS_CLOSED', `progress ${packetId} is ${progress.status}`);
      }
      const nextSequence = progress.steps.length + 1;
      if (step.sequence !== nextSequence) {
        throw this.fail(packetId, 'OUT_OF_ORDER', `expected step ${nextSequence}, got ${step.sequence}`, { nextSequence });
      }
      if (!progress.requiredDocuments.includes(step.type)) {
        throw this.fail(packetId, 'INVALID_STEP', `document type ${step.type} is not required for this packet`);
      }

      const updated: KycPacketProgress = {
        ...progress,
        steps: [...progress.steps, { sequence: step.sequence, type: step.type, sha256: step.sha256, recordedAt: nowSeconds }],
        updatedAt: nowSeconds,
        version: progress.version + 1,
      };
      await this.store.save(updated, progress.version);
      const checkpoint = progressCheckpoint(updated);
      this.events.emit({
        name: 'kyc_packet.progress_step_recorded',
        packetId,
        sequence: step.sequence,
        type: step.type,
        missing: checkpoint.missing.length,
      });
      return { checkpoint, duplicate: false };
    });
  }

  /** Create the packet from the collected documents. Safe to call again. */
  async complete(packetId: string, options: { provider: string }): Promise<KycProgressCompletion> {
    if (!ID.test(packetId)) throw new KycProgressError('INVALID_PROGRESS', 'packetId is invalid');
    if (typeof options?.provider !== 'string' || !PROVIDER.test(options.provider)) {
      throw new KycProgressError('INVALID_STEP', 'provider is invalid');
    }

    return this.withRetry(packetId, async () => {
      const nowSeconds = this.nowSeconds();
      const loaded = await this.store.load(packetId);
      if (!loaded) throw this.fail(packetId, 'PROGRESS_NOT_FOUND', `progress ${packetId} was not found`);
      if (loaded.provider !== options.provider) {
        throw this.fail(packetId, 'PROVIDER_MISMATCH', 'completion was sent by a different provider');
      }
      const documents = collectedDocuments(loaded);

      if (loaded.status === 'submitted') {
        const packet = await this.packets.get(packetId);
        if (!packet) throw this.fail(packetId, 'PROGRESS_CLOSED', `packet ${packetId} is missing`);
        return { checkpoint: progressCheckpoint(loaded), packet, alreadyCompleted: true };
      }
      const progress = await this.expireIfDue(loaded, nowSeconds);
      if (progress.status === 'abandoned') {
        throw this.fail(packetId, 'PROGRESS_EXPIRED', `progress ${packetId} can no longer be resumed`);
      }
      const checkpoint = progressCheckpoint(progress);
      if (!checkpoint.ready) {
        throw this.fail(packetId, 'INCOMPLETE', `missing ${checkpoint.missing.join(', ')}`, {
          missing: checkpoint.missing,
          nextSequence: checkpoint.nextSequence,
        });
      }

      let packet: KycPacket;
      let alreadyCompleted = false;
      try {
        packet = await this.packets.receivePacket({
          packetId,
          customerId: progress.customerId,
          provider: progress.provider,
          jurisdiction: progress.jurisdiction,
          documents,
          submittedAt: nowSeconds,
        });
      } catch (err) {
        if (!(err instanceof KycPacketError && err.code === 'PACKET_EXISTS')) throw err;
        // An earlier attempt created the packet but crashed before closing the progress record.
        const existing = await this.packets.get(packetId);
        if (
          !existing ||
          existing.customerId !== progress.customerId ||
          existing.provider !== progress.provider ||
          !samePacketDocuments(existing, documents)
        ) {
          throw this.fail(packetId, 'STEP_CONFLICT', `packet ${packetId} exists with different documents`);
        }
        packet = existing;
        alreadyCompleted = true;
      }

      const closed: KycPacketProgress = { ...progress, status: 'submitted', updatedAt: nowSeconds, version: progress.version + 1 };
      await this.store.save(closed, progress.version);
      this.events.emit({
        name: 'kyc_packet.progress_completed',
        packetId,
        documents: documents.length,
        steps: progress.steps.length,
        recovered: alreadyCompleted,
      });
      return { checkpoint: progressCheckpoint(closed), packet, alreadyCompleted };
    });
  }

  private async expireIfDue(progress: KycPacketProgress, nowSeconds: number): Promise<KycPacketProgress> {
    if (progress.status !== 'collecting' || nowSeconds <= progress.resumableUntil) return progress;
    const abandoned: KycPacketProgress = { ...progress, status: 'abandoned', updatedAt: nowSeconds, version: progress.version + 1 };
    try {
      await this.store.save(abandoned, progress.version);
    } catch (err) {
      if (err instanceof KycPacketPersistenceError && err.code === 'CONFLICT') {
        const latest = await this.store.load(progress.packetId);
        return latest ?? abandoned;
      }
      throw err;
    }
    this.events.emit({ name: 'kyc_packet.progress_abandoned', packetId: progress.packetId, steps: progress.steps.length });
    return abandoned;
  }

  private async withRetry<T>(packetId: string, operation: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await operation();
      } catch (err) {
        const conflict = err instanceof KycPacketPersistenceError && err.code === 'CONFLICT';
        if (!conflict) throw err;
        if (attempt >= this.maxConflictRetries) {
          throw this.fail(packetId, 'CONFLICT', `progress ${packetId} kept changing; retry later`);
        }
        this.events.emit({ name: 'kyc_packet.progress_conflict_retried', packetId, attempt: attempt + 1 });
      }
    }
  }

  private reject(packetId: string, reason: string): void {
    this.events.emit({ name: 'kyc_packet.progress_step_rejected', packetId, reason });
  }

  private fail(packetId: string, code: KycProgressErrorCode, message: string, details: Record<string, unknown> = {}): KycProgressError {
    this.reject(packetId, code.toLowerCase());
    return new KycProgressError(code, message, details);
  }
}
