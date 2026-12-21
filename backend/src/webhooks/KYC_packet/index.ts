/**
 * Signed KYC packet webhook (#1767).
 *
 * The KYC provider posts packet submissions and review decisions here. The
 * webhook verifies an HMAC-SHA256 signature, refuses payloads that carry raw
 * identity values or document bytes, dispatches each event type to a strategy
 * and calls `KycPacketService`, which persists through the repository boundary
 * in `backend/src/lib/KYC_packet.ts`.
 *
 *   x-kyc-packet-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
 *
 * Event ids are processed once; a retry returns the original response marked
 * `duplicate: true`. Refusals the sender can fix by retrying the same event
 * (an out-of-order progress step, a concurrent write) are not remembered, so
 * a resumed delivery is applied instead of replaying the refusal.
 *
 * Resumable progress (#1747): `kyc.packet.started`, `kyc.packet.document_recorded`
 * and `kyc.packet.completed` drive `KycPacketProgressTracker` in
 * `backend/src/events/KYC_packet.ts`. Every response carries the checkpoint
 * (`nextSequence`, `collected`, `missing`) the provider resumes from.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  InMemoryKycPacketRepository,
  KycPacketError,
  KycPacketPersistenceError,
  KycPacketService,
  type KycPacketRepository,
} from '../../lib/KYC_packet.js';
import { createKycPacketEvents, type KycEventSink } from '../../lib/kycEvents.js';
import {
  InMemoryKycPacketProgressStore,
  KycPacketProgressTracker,
  KycProgressError,
  type KycPacketProgressStore,
  type KycProgressCheckpoint,
} from '../../events/KYC_packet.js';

export const KYC_PACKET_SIGNATURE_HEADER = 'x-kyc-packet-signature';
export const KYC_PACKET_SIGNATURE_TOLERANCE_SECONDS = 300;
export const MIN_KYC_PACKET_SECRET_LENGTH = 32;
export const MAX_KYC_PACKET_BODY_BYTES = 32 * 1024;

const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SENSITIVE_KEYS = new Set([
  'ssn',
  'socialsecuritynumber',
  'social_security_number',
  'nationalid',
  'national_id',
  'documentnumber',
  'document_number',
  'passportnumber',
  'passport_number',
  'driverslicense',
  'drivers_license',
  'taxid',
  'tax_id',
  'file',
  'content',
  'documentimage',
  'document_image',
  'rawdocument',
  'raw_document',
  'documentbytes',
  'document_bytes',
  'iban',
  'bankaccountnumber',
  'bank_account_number',
]);

export type KycWebhookStatus = 200 | 400 | 401 | 404 | 409 | 413 | 422 | 500 | 503;

export type KycWebhookResult = {
  status: KycWebhookStatus;
  duplicate?: boolean;
  body: Record<string, unknown>;
};

export interface KycWebhookEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

export interface KycWebhookStrategy {
  readonly type: string;
  handle(data: Record<string, unknown>): Promise<KycWebhookResult>;
}

export interface KycPacketWebhookOptions {
  /** Secrets, newest first. Defaults to KYC_PACKET_WEBHOOK_SECRETS. */
  secrets?: readonly string[];
  repository?: KycPacketRepository;
  service?: KycPacketService;
  /** Resumable progress tracker; defaults to one over `progressStore` and the packet service. */
  progress?: KycPacketProgressTracker;
  progressStore?: KycPacketProgressStore;
  events?: KycEventSink;
  now?: () => number;
  toleranceSeconds?: number;
  maxRememberedEvents?: number;
}

function failed(status: KycWebhookStatus, code: string, extra: Record<string, unknown> = {}): KycWebhookResult {
  return { status, body: { error: { code, ...extra } } };
}

export function parseKycPacketSecrets(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= MIN_KYC_PACKET_SECRET_LENGTH);
}

export function signKycPacketPayload(secret: string, rawBody: string, timestampSeconds: number): string {
  const mac = createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`).digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export type KycSignatureResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' | 'unconfigured' };

export function verifyKycPacketSignature(
  header: string | undefined,
  rawBody: string | undefined,
  secrets: readonly string[],
  nowSeconds: number,
  toleranceSeconds = KYC_PACKET_SIGNATURE_TOLERANCE_SECONDS,
): KycSignatureResult {
  if (secrets.length === 0) return { ok: false, reason: 'unconfigured' };
  if (!header || rawBody === undefined) return { ok: false, reason: 'missing' };
  if (header.length > 1024) return { ok: false, reason: 'malformed' };

  let timestamp: number | undefined;
  const candidates: Buffer[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.trim().split('=', 2);
    if (key === 't' && /^\d{1,12}$/.test(value ?? '')) timestamp = Number(value);
    else if (key === 'v1' && HEX64.test(value ?? '')) candidates.push(Buffer.from(value, 'hex'));
  }
  if (timestamp === undefined || candidates.length === 0 || candidates.length > 4) return { ok: false, reason: 'malformed' };
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return { ok: false, reason: 'stale' };

  for (const secret of secrets) {
    const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
    if (candidates.some((candidate) => timingSafeEqual(candidate, expected))) return { ok: true, timestamp };
  }
  return { ok: false, reason: 'mismatch' };
}

/** Return the dotted path of the first raw identity or document field, if any. */
export function findKycSensitiveField(value: unknown, path = ''): string | null {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findKycSensitiveField(value[index], `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (SENSITIVE_KEYS.has(key.toLowerCase()) || SENSITIVE_KEYS.has(normalized)) {
      return path ? `${path}.${key}` : key;
    }
    const found = findKycSensitiveField(child, path ? `${path}.${key}` : key);
    if (found) return found;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class KycPacketWebhook {
  private readonly secrets: readonly string[];
  private readonly service: KycPacketService;
  private readonly progress: KycPacketProgressTracker;
  private readonly events: KycEventSink;
  private readonly now: () => number;
  private readonly toleranceSeconds: number;
  private readonly maxRememberedEvents: number;
  private readonly strategies = new Map<string, KycWebhookStrategy>();
  private readonly seen = new Map<string, { status: KycWebhookStatus; body: Record<string, unknown> }>();

  constructor(options: KycPacketWebhookOptions = {}) {
    this.secrets = options.secrets ?? parseKycPacketSecrets(process.env.KYC_PACKET_WEBHOOK_SECRETS);
    this.now = options.now ?? Date.now;
    this.events = options.events ?? createKycPacketEvents();
    this.toleranceSeconds = options.toleranceSeconds ?? KYC_PACKET_SIGNATURE_TOLERANCE_SECONDS;
    this.maxRememberedEvents = options.maxRememberedEvents ?? 50_000;
    this.service = options.service ?? new KycPacketService(options.repository ?? new InMemoryKycPacketRepository(), {
      now: this.now,
      events: this.events,
    });
    this.progress = options.progress ?? new KycPacketProgressTracker(
      options.progressStore ?? new InMemoryKycPacketProgressStore(),
      this.service,
      { now: this.now, events: this.events },
    );

    this.registerStrategy({
      type: 'kyc.packet.submitted',
      handle: (data) => this.onSubmitted(data),
    });
    this.registerStrategy({
      type: 'kyc.packet.decided',
      handle: (data) => this.onDecided(data),
    });
    this.registerStrategy({
      type: 'kyc.packet.started',
      handle: (data) => this.onProgressStarted(data),
    });
    this.registerStrategy({
      type: 'kyc.packet.document_recorded',
      handle: (data) => this.onDocumentRecorded(data),
    });
    this.registerStrategy({
      type: 'kyc.packet.completed',
      handle: (data) => this.onProgressCompleted(data),
    });
  }

  /** Checkpoint for a packet being assembled, for status endpoints and support tooling. */
  async progressCheckpoint(packetId: string): Promise<KycProgressCheckpoint | null> {
    return this.progress.checkpoint(packetId);
  }

  registerStrategy(strategy: KycWebhookStrategy): this {
    if (!strategy || typeof strategy.type !== 'string' || strategy.type.length === 0 || typeof strategy.handle !== 'function') {
      throw new Error('invalid KYC webhook strategy');
    }
    this.strategies.set(strategy.type, strategy);
    return this;
  }

  async handle(rawBody: string | undefined, signatureHeader: string | undefined): Promise<KycWebhookResult> {
    const nowSeconds = Math.floor(this.now() / 1000);
    if (typeof rawBody === 'string' && Buffer.byteLength(rawBody, 'utf8') > MAX_KYC_PACKET_BODY_BYTES) {
      return failed(413, 'REQUEST_TOO_LARGE');
    }
    const signature = verifyKycPacketSignature(signatureHeader, rawBody, this.secrets, nowSeconds, this.toleranceSeconds);
    if (!signature.ok) {
      this.events.emit({ name: 'kyc_packet.signature_rejected', reason: signature.reason });
      const status: KycWebhookStatus = signature.reason === 'unconfigured' ? 503 : 401;
      return failed(status, signature.reason === 'unconfigured' ? 'WEBHOOK_UNCONFIGURED' : 'INVALID_SIGNATURE');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody!);
    } catch {
      return failed(400, 'INVALID_JSON');
    }
    if (!isRecord(parsed) || typeof parsed.id !== 'string' || !EVENT_ID.test(parsed.id) || typeof parsed.type !== 'string' || !isRecord(parsed.data)) {
      return failed(400, 'INVALID_EVENT');
    }

    const previous = this.seen.get(parsed.id);
    if (previous) {
      this.events.emit({ name: 'kyc_packet.webhook_duplicate', eventId: parsed.id, type: parsed.type });
      return { status: previous.status, duplicate: true, body: previous.body };
    }

    const sensitive = findKycSensitiveField(parsed.data);
    if (sensitive) {
      this.events.emit({ name: 'kyc_packet.webhook_refused', eventId: parsed.id, reason: 'sensitive_field' });
      return this.remember(parsed.id, failed(422, 'SENSITIVE_FIELD_REJECTED', { field: sensitive }));
    }

    const strategy = this.strategies.get(parsed.type);
    if (!strategy) {
      this.events.emit({ name: 'kyc_packet.webhook_refused', eventId: parsed.id, reason: 'unknown_type' });
      return this.remember(parsed.id, failed(400, 'INVALID_EVENT', { reason: 'unknown_type' }));
    }

    try {
      const result = await strategy.handle(parsed.data);
      this.events.emit({
        name: result.status === 200 ? 'kyc_packet.webhook_applied' : 'kyc_packet.webhook_refused',
        eventId: parsed.id,
        type: parsed.type,
        ...(result.status === 200 ? {} : { reason: String((result.body.error as { code?: unknown } | undefined)?.code ?? result.status) }),
      });
      if (isRetryableRefusal(result)) return result;
      return this.remember(parsed.id, result);
    } catch {
      this.events.emit({ name: 'kyc_packet.webhook_refused', eventId: parsed.id, type: parsed.type, reason: 'unexpected_error' });
      return failed(500, 'INTERNAL_ERROR');
    }
  }

  private async onSubmitted(data: Record<string, unknown>): Promise<KycWebhookResult> {
    try {
      const packet = await this.service.receivePacket(data);
      return { status: 200, body: { data: { packetId: packet.packetId, status: packet.status } } };
    } catch (err) {
      return mapServiceError(err);
    }
  }

  private async onDecided(data: Record<string, unknown>): Promise<KycWebhookResult> {
    const { packetId, decision, reviewerId, reason } = data;
    if (typeof packetId !== 'string' || (decision !== 'verified' && decision !== 'rejected') || typeof reviewerId !== 'string') {
      return failed(422, 'INVALID_EVENT');
    }
    try {
      const packet = await this.service.transition(packetId, decision === 'verified' ? 'verify' : 'reject', {
        actor: reviewerId,
        ...(typeof reason === 'string' ? { reason } : {}),
      });
      return { status: 200, body: { data: { packetId: packet.packetId, status: packet.status } } };
    } catch (err) {
      return mapServiceError(err);
    }
  }

  private async onProgressStarted(data: Record<string, unknown>): Promise<KycWebhookResult> {
    try {
      return progressOk(await this.progress.start(data));
    } catch (err) {
      return mapServiceError(err);
    }
  }

  private async onDocumentRecorded(data: Record<string, unknown>): Promise<KycWebhookResult> {
    const { packetId, ...step } = data;
    if (typeof packetId !== 'string') return failed(422, 'INVALID_EVENT');
    try {
      const result = await this.progress.recordDocument(packetId, step);
      return progressOk(result.checkpoint, result.duplicate ? { duplicateStep: true } : {});
    } catch (err) {
      return mapServiceError(err);
    }
  }

  private async onProgressCompleted(data: Record<string, unknown>): Promise<KycWebhookResult> {
    const { packetId, provider } = data;
    if (typeof packetId !== 'string' || typeof provider !== 'string') return failed(422, 'INVALID_EVENT');
    try {
      const result = await this.progress.complete(packetId, { provider });
      return progressOk(result.checkpoint, { packetStatus: result.packet.status });
    } catch (err) {
      return mapServiceError(err);
    }
  }

  private remember(eventId: string, result: KycWebhookResult): KycWebhookResult {
    if (this.seen.size >= this.maxRememberedEvents) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(eventId, { status: result.status, body: result.body });
    return result;
  }
}

function progressOk(checkpoint: KycProgressCheckpoint, extra: Record<string, unknown> = {}): KycWebhookResult {
  return { status: 200, body: { data: { ...checkpoint, ...extra } } };
}

/** Codes a sender fixes by sending the same event again later; never cached under the event id. */
const RETRYABLE_CODES = new Set(['OUT_OF_ORDER', 'CONFLICT']);

function isRetryableRefusal(result: KycWebhookResult): boolean {
  const code = (result.body.error as { code?: unknown } | undefined)?.code;
  return result.status === 409 && typeof code === 'string' && RETRYABLE_CODES.has(code);
}

const PROGRESS_STATUS: Record<KycProgressError['code'], KycWebhookStatus> = {
  INVALID_PROGRESS: 422,
  INVALID_STEP: 422,
  PROVIDER_MISMATCH: 422,
  PROGRESS_NOT_FOUND: 404,
  PROGRESS_EXISTS: 409,
  PROGRESS_CLOSED: 409,
  PROGRESS_EXPIRED: 409,
  OUT_OF_ORDER: 409,
  STEP_CONFLICT: 409,
  INCOMPLETE: 409,
  CONFLICT: 409,
};

function mapServiceError(err: unknown): KycWebhookResult {
  if (err instanceof KycProgressError) {
    return failed(PROGRESS_STATUS[err.code], err.code, err.details);
  }
  if (err instanceof KycPacketError) {
    switch (err.code) {
      case 'PACKET_NOT_FOUND':
        return failed(404, err.code);
      case 'PACKET_EXISTS':
      case 'INVALID_TRANSITION':
      case 'PACKET_EXPIRED':
        return failed(409, err.code);
      default:
        return failed(422, err.code);
    }
  }
  if (err instanceof KycPacketPersistenceError) {
    return failed(409, err.code);
  }
  return failed(500, 'INTERNAL_ERROR');
}
