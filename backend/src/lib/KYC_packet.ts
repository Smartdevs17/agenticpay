/**
 * KYC packet model, state machine and persistence boundary (#1767).
 *
 * A KYC packet holds only metadata and document hashes: provider, customer id,
 * jurisdiction, document types with their SHA-256 digests, and review state.
 * Raw identity values and document bytes never enter this module.
 *
 * Persistence sits behind `KycPacketRepository`. Saves are optimistic: the
 * caller passes the version it read, and the repository fails with
 * `KycPacketPersistenceError('CONFLICT')` when another writer changed the
 * packet first. `KycPacketService` owns the state machine and turns repository
 * conflicts into a refused transition instead of overwriting a concurrent
 * review.
 */
import type { KycEventSink, KycEventName } from './kycEvents.js';

export type KycPacketStatus = 'received' | 'under_review' | 'verified' | 'rejected' | 'expired';

export type KycDocumentType = 'passport' | 'national_id' | 'drivers_license' | 'proof_of_address' | 'selfie';

export interface KycPacketDocument {
  type: KycDocumentType;
  /** Hex SHA-256 of the stored document; the document itself lives in the vault. */
  sha256: string;
}

export interface KycPacket {
  packetId: string;
  customerId: string;
  provider: string;
  status: KycPacketStatus;
  jurisdiction: string;
  documents: KycPacketDocument[];
  /** Unix seconds. */
  submittedAt: number;
  updatedAt: number;
  expiresAt?: number;
  reviewedBy?: string;
  reason?: string;
  version: number;
}

export type KycPacketAction = 'start_review' | 'verify' | 'reject' | 'expire';

export type KycPacketErrorCode =
  | 'INVALID_PACKET'
  | 'INVALID_TRANSITION'
  | 'PACKET_EXISTS'
  | 'PACKET_NOT_FOUND'
  | 'PACKET_EXPIRED';

export class KycPacketError extends Error {
  readonly code: KycPacketErrorCode;

  constructor(code: KycPacketErrorCode, message: string) {
    super(message);
    this.name = 'KycPacketError';
    this.code = code;
  }
}

export type KycPersistenceErrorCode = 'CONFLICT' | 'INVALID_PACKET';

export class KycPacketPersistenceError extends Error {
  readonly code: KycPersistenceErrorCode;

  constructor(code: KycPersistenceErrorCode, message: string) {
    super(message);
    this.name = 'KycPacketPersistenceError';
    this.code = code;
  }
}

export interface KycPacketRepository {
  load(packetId: string): Promise<KycPacket | null>;
  /** Save when the stored version equals `expectedVersion`; null means the packet must not exist yet. */
  save(packet: KycPacket, expectedVersion: number | null): Promise<void>;
}

/** In-memory boundary for tests and single-process deployments. */
export class InMemoryKycPacketRepository implements KycPacketRepository {
  private readonly packets = new Map<string, KycPacket>();

  async load(packetId: string): Promise<KycPacket | null> {
    const packet = this.packets.get(packetId);
    return packet ? clonePacket(packet) : null;
  }

  async save(packet: KycPacket, expectedVersion: number | null): Promise<void> {
    const current = this.packets.get(packet.packetId);
    const currentVersion = current ? current.version : null;
    if (currentVersion !== expectedVersion) {
      throw new KycPacketPersistenceError('CONFLICT', `packet ${packet.packetId} changed since version ${String(expectedVersion)}`);
    }
    this.packets.set(packet.packetId, clonePacket(packet));
  }
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const PROVIDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const COUNTRY = /^[A-Z]{2}(-[A-Z0-9]{1,3})?$/;
const SHA256 = /^[0-9a-f]{64}$/;
export const KYC_DOCUMENT_TYPES: readonly KycDocumentType[] = ['passport', 'national_id', 'drivers_license', 'proof_of_address', 'selfie'];
const DOCUMENT_TYPES = KYC_DOCUMENT_TYPES;
export const MAX_KYC_DOCUMENTS = 20;

const TRANSITIONS: Record<KycPacketAction, { from: readonly KycPacketStatus[]; to: KycPacketStatus }> = {
  start_review: { from: ['received'], to: 'under_review' },
  verify: { from: ['received', 'under_review'], to: 'verified' },
  reject: { from: ['received', 'under_review'], to: 'rejected' },
  expire: { from: ['received', 'under_review', 'verified'], to: 'expired' },
};

function clonePacket(packet: KycPacket): KycPacket {
  return { ...packet, documents: packet.documents.map((document) => ({ ...document })) };
}

export interface CreateKycPacketInput {
  packetId: string;
  customerId: string;
  provider: string;
  jurisdiction: string;
  documents: readonly KycPacketDocument[];
  submittedAt?: number;
  expiresAt?: number;
}

export function validateKycPacketInput(input: unknown, nowSeconds: number): CreateKycPacketInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new KycPacketError('INVALID_PACKET', 'KYC packet must be an object');
  }
  const data = input as Record<string, unknown>;
  if (typeof data.packetId !== 'string' || !ID.test(data.packetId)) throw new KycPacketError('INVALID_PACKET', 'packetId is invalid');
  if (typeof data.customerId !== 'string' || !ID.test(data.customerId)) throw new KycPacketError('INVALID_PACKET', 'customerId is invalid');
  if (typeof data.provider !== 'string' || !PROVIDER.test(data.provider)) throw new KycPacketError('INVALID_PACKET', 'provider is invalid');
  if (typeof data.jurisdiction !== 'string' || !COUNTRY.test(data.jurisdiction)) {
    throw new KycPacketError('INVALID_PACKET', 'jurisdiction must be an uppercase country or subdivision code');
  }
  if (!Array.isArray(data.documents) || data.documents.length === 0 || data.documents.length > MAX_KYC_DOCUMENTS) {
    throw new KycPacketError('INVALID_PACKET', `documents must contain 1-${MAX_KYC_DOCUMENTS} entries`);
  }
  const documents: KycPacketDocument[] = [];
  const seen = new Set<string>();
  for (const raw of data.documents) {
    if (typeof raw !== 'object' || raw === null) throw new KycPacketError('INVALID_PACKET', 'document entry must be an object');
    const { type, sha256 } = raw as Record<string, unknown>;
    if (typeof type !== 'string' || !DOCUMENT_TYPES.includes(type as KycDocumentType)) {
      throw new KycPacketError('INVALID_PACKET', 'document type is not supported');
    }
    if (typeof sha256 !== 'string' || !SHA256.test(sha256)) {
      throw new KycPacketError('INVALID_PACKET', 'document sha256 must be 64 lowercase hex characters');
    }
    if (seen.has(type)) throw new KycPacketError('INVALID_PACKET', `document type ${type} is listed twice`);
    seen.add(type);
    documents.push({ type: type as KycDocumentType, sha256 });
  }
  const submittedAt = data.submittedAt === undefined ? nowSeconds : data.submittedAt;
  if (typeof submittedAt !== 'number' || !Number.isSafeInteger(submittedAt) || submittedAt < 0) {
    throw new KycPacketError('INVALID_PACKET', 'submittedAt must be a unix timestamp in seconds');
  }
  if (data.expiresAt !== undefined) {
    if (typeof data.expiresAt !== 'number' || !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= submittedAt) {
      throw new KycPacketError('INVALID_PACKET', 'expiresAt must be after submittedAt');
    }
  }
  return {
    packetId: data.packetId,
    customerId: data.customerId,
    provider: data.provider,
    jurisdiction: data.jurisdiction,
    documents,
    submittedAt,
    ...(typeof data.expiresAt === 'number' ? { expiresAt: data.expiresAt } : {}),
  };
}

export interface KycPacketServiceOptions {
  now?: () => number;
  events?: KycEventSink;
}

export interface KycTransitionOptions {
  actor: string;
  reason?: string;
  nowSeconds?: number;
}

export class KycPacketService {
  private readonly repository: KycPacketRepository;
  private readonly now: () => number;
  private readonly events: KycEventSink;

  constructor(repository: KycPacketRepository, options: KycPacketServiceOptions = {}) {
    this.repository = repository;
    this.now = options.now ?? Date.now;
    this.events = options.events ?? { emit: () => {} };
  }

  async receivePacket(input: unknown): Promise<KycPacket> {
    const nowSeconds = Math.floor(this.now() / 1000);
    const validated = validateKycPacketInput(input, nowSeconds);
    const existing = await this.repository.load(validated.packetId);
    if (existing) throw new KycPacketError('PACKET_EXISTS', `packet ${validated.packetId} already exists`);
    const packet: KycPacket = {
      packetId: validated.packetId,
      customerId: validated.customerId,
      provider: validated.provider,
      status: 'received',
      jurisdiction: validated.jurisdiction,
      documents: validated.documents.map((document) => ({ ...document })),
      submittedAt: validated.submittedAt ?? nowSeconds,
      updatedAt: nowSeconds,
      version: 1,
      ...(validated.expiresAt !== undefined ? { expiresAt: validated.expiresAt } : {}),
    };
    await this.repository.save(packet, null);
    this.events.emit({ name: 'kyc_packet.received', packetId: packet.packetId, provider: packet.provider });
    return clonePacket(packet);
  }

  async transition(packetId: string, action: KycPacketAction, options: KycTransitionOptions): Promise<KycPacket> {
    if (!ID.test(packetId)) throw new KycPacketError('INVALID_PACKET', 'packetId is invalid');
    if (!(action in TRANSITIONS)) throw new KycPacketError('INVALID_TRANSITION', `unknown action ${String(action)}`);
    if (typeof options?.actor !== 'string' || !ID.test(options.actor)) {
      throw new KycPacketError('INVALID_PACKET', 'actor is required');
    }
    if (action === 'reject' && (typeof options.reason !== 'string' || options.reason.trim().length === 0 || options.reason.length > 500)) {
      throw new KycPacketError('INVALID_PACKET', 'reject requires a reason of at most 500 characters');
    }
    const nowSeconds = options.nowSeconds ?? Math.floor(this.now() / 1000);
    const packet = await this.repository.load(packetId);
    if (!packet) throw new KycPacketError('PACKET_NOT_FOUND', `packet ${packetId} was not found`);

    const rule = TRANSITIONS[action];
    if (!rule.from.includes(packet.status)) {
      this.events.emit({
        name: 'kyc_packet.transition_rejected',
        packetId,
        action,
        status: packet.status,
        reason: 'illegal_transition',
      });
      throw new KycPacketError('INVALID_TRANSITION', `cannot ${action} a packet in status ${packet.status}`);
    }
    if (packet.expiresAt !== undefined && nowSeconds > packet.expiresAt && action !== 'expire' && action !== 'reject') {
      this.events.emit({ name: 'kyc_packet.transition_rejected', packetId, action, reason: 'expired' });
      throw new KycPacketError('PACKET_EXPIRED', `packet ${packetId} expired at ${packet.expiresAt}`);
    }

    const updated: KycPacket = {
      ...packet,
      status: rule.to,
      updatedAt: nowSeconds,
      version: packet.version + 1,
      ...(action === 'verify' || action === 'reject' ? { reviewedBy: options.actor } : {}),
      ...(typeof options.reason === 'string' ? { reason: options.reason.trim() } : {}),
    };
    try {
      await this.repository.save(updated, packet.version);
    } catch (err) {
      if (err instanceof KycPacketPersistenceError && err.code === 'CONFLICT') {
        this.events.emit({ name: 'kyc_packet.persistence_conflict', packetId, action });
        throw new KycPacketPersistenceError('CONFLICT', `packet ${packetId} was updated concurrently; retry the transition`);
      }
      throw err;
    }
    this.events.emit({ name: 'kyc_packet.transitioned', packetId, action, status: updated.status });
    return clonePacket(updated);
  }

  async get(packetId: string): Promise<KycPacket | null> {
    return this.repository.load(packetId);
  }
}

export type { KycEventName, KycEventSink };
