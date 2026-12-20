/**
 * Signed chargeback record webhook with resumable progress (#1735).
 *
 * Payment processors deliver chargeback disputes and evidence in stages.
 * This module verifies the webhook HMAC-SHA256 signature (`t=<unix>,v1=<hex>`),
 * rejects payloads containing sensitive raw card/PII fields, and drives a
 * resumable progress tracker so interrupted submissions can resume from the
 * exact `nextSequence` checkpoint without duplicating or losing steps.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  createChargeback,
  getChargeback,
  submitEvidence,
  updateChargebackStatus,
  type Chargeback,
  type ChargebackReason,
  type EvidenceType,
} from '../services/chargebacks.js';

export const CHARGEBACK_SIGNATURE_HEADER = 'x-chargeback-record-signature';
export const CHARGEBACK_SIGNATURE_TOLERANCE_SECONDS = 300;
export const MIN_CHARGEBACK_WEBHOOK_SECRET_LENGTH = 32;
export const MAX_CHARGEBACK_WEBHOOK_BODY_BYTES = 32 * 1024;
export const DEFAULT_CHARGEBACK_RESUME_TTL_SECONDS = 7 * 24 * 60 * 60;

const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const SENSITIVE_KEYS = new Set([
  'pan',
  'cardnumber',
  'card_number',
  'cvv',
  'cvc',
  'pin',
  'ssn',
  'socialsecuritynumber',
  'social_security_number',
  'rawcard',
  'raw_card',
  'trackdata',
  'track_data',
  'accountnumber',
  'account_number',
]);

export type ChargebackWebhookStatus = 200 | 400 | 401 | 404 | 409 | 413 | 422 | 500;

export type ChargebackProgressStatus = 'collecting' | 'submitted' | 'abandoned';

export type ChargebackStepKind = EvidenceType;

export interface ChargebackProgressStep {
  sequence: number;
  evidenceType: ChargebackStepKind;
  fileHash: string;
  description: string;
  recordedAt: number;
}

export interface ChargebackProgressRecord {
  recordId: string;
  chargebackId: string;
  transactionId: string;
  merchantId: string;
  processor: string;
  amount: number;
  currency: string;
  reason: ChargebackReason;
  requiredEvidence: ChargebackStepKind[];
  steps: ChargebackProgressStep[];
  status: ChargebackProgressStatus;
  startedAt: number;
  updatedAt: number;
  resumableUntil: number;
  version: number;
}

export interface ChargebackProgressCheckpoint {
  recordId: string;
  chargebackId: string;
  status: ChargebackProgressStatus;
  nextSequence: number;
  collected: ChargebackStepKind[];
  missing: ChargebackStepKind[];
  ready: boolean;
  resumableUntil: number;
  version: number;
}

export type ChargebackProgressErrorCode =
  | 'INVALID_PROGRESS'
  | 'INVALID_STEP'
  | 'PROGRESS_NOT_FOUND'
  | 'PROGRESS_CLOSED'
  | 'PROGRESS_EXPIRED'
  | 'PROCESSOR_MISMATCH'
  | 'OUT_OF_ORDER'
  | 'STEP_CONFLICT'
  | 'INCOMPLETE'
  | 'CONFLICT';

export const CHARGEBACK_PROGRESS_HTTP_STATUS: Record<ChargebackProgressErrorCode, ChargebackWebhookStatus> = {
  INVALID_PROGRESS: 422,
  INVALID_STEP: 422,
  PROGRESS_NOT_FOUND: 404,
  PROGRESS_CLOSED: 409,
  PROGRESS_EXPIRED: 409,
  PROCESSOR_MISMATCH: 409,
  OUT_OF_ORDER: 409,
  STEP_CONFLICT: 409,
  INCOMPLETE: 422,
  CONFLICT: 409,
};

export class ChargebackProgressError extends Error {
  readonly code: ChargebackProgressErrorCode;
  readonly checkpoint?: ChargebackProgressCheckpoint;

  constructor(
    code: ChargebackProgressErrorCode,
    message: string,
    checkpoint?: ChargebackProgressCheckpoint,
  ) {
    super(message);
    this.name = 'ChargebackProgressError';
    this.code = code;
    this.checkpoint = checkpoint;
  }
}

export interface ChargebackRecordEvent {
  type:
    | 'chargeback_record.progress_started'
    | 'chargeback_record.progress_resumed'
    | 'chargeback_record.step_recorded'
    | 'chargeback_record.step_replayed'
    | 'chargeback_record.completed'
    | 'chargeback_record.abandoned'
    | 'chargeback_record.webhook_rejected';
  recordId?: string;
  chargebackId?: string;
  sequence?: number;
  reason?: string;
}

export type ChargebackRecordEventSink = (event: ChargebackRecordEvent) => void;

export interface ChargebackProgressStore {
  load(recordId: string): Promise<ChargebackProgressRecord | null>;
  save(record: ChargebackProgressRecord, expectedVersion: number): Promise<void>;
}

export class InMemoryChargebackProgressStore implements ChargebackProgressStore {
  private readonly records = new Map<string, ChargebackProgressRecord>();

  async load(recordId: string): Promise<ChargebackProgressRecord | null> {
    const record = this.records.get(recordId);
    if (!record) return null;
    return {
      ...record,
      requiredEvidence: [...record.requiredEvidence],
      steps: record.steps.map((s) => ({ ...s })),
    };
  }

  async save(record: ChargebackProgressRecord, expectedVersion: number): Promise<void> {
    const existing = this.records.get(record.recordId);
    const currentVersion = existing ? existing.version : 0;
    if (currentVersion !== expectedVersion) {
      throw new ChargebackProgressError(
        'CONFLICT',
        `Concurrent update on chargeback progress ${record.recordId}`,
      );
    }
    this.records.set(record.recordId, {
      ...record,
      requiredEvidence: [...record.requiredEvidence],
      steps: record.steps.map((s) => ({ ...s })),
    });
  }
}

export interface StartChargebackProgressInput {
  recordId: string;
  chargebackId: string;
  transactionId: string;
  merchantId: string;
  processor: string;
  amount: number;
  currency: string;
  reason: ChargebackReason;
  requiredEvidence: ChargebackStepKind[];
  resumableTtlSeconds?: number;
  now?: number;
}

export interface RecordChargebackStepInput {
  recordId: string;
  processor: string;
  sequence: number;
  evidenceType: ChargebackStepKind;
  fileHash: string;
  description: string;
  now?: number;
}

export interface CompleteChargebackProgressInput {
  recordId: string;
  processor: string;
  submittedBy?: string;
  now?: number;
}

export interface ChargebackWebhookResult {
  status: ChargebackWebhookStatus;
  duplicate?: boolean;
  body: Record<string, unknown>;
}

export interface ChargebackWebhookEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

export interface ChargebackWebhookOptions {
  secret: string;
  tracker?: ChargebackProgressTracker;
  now?: () => number;
  onEvent?: ChargebackRecordEventSink;
}

function emit(sink: ChargebackRecordEventSink | undefined, event: ChargebackRecordEvent): void {
  try {
    sink?.(event);
  } catch {
    // Observability must never interrupt webhook processing.
  }
}

function toCheckpoint(record: ChargebackProgressRecord): ChargebackProgressCheckpoint {
  const collectedSet = new Set<ChargebackStepKind>();
  for (const step of record.steps) {
    collectedSet.add(step.evidenceType);
  }
  const collected = Array.from(collectedSet);
  const missing = record.requiredEvidence.filter((req) => !collectedSet.has(req));
  return {
    recordId: record.recordId,
    chargebackId: record.chargebackId,
    status: record.status,
    nextSequence: record.steps.length + 1,
    collected,
    missing,
    ready: missing.length === 0,
    resumableUntil: record.resumableUntil,
    version: record.version,
  };
}

function assertNonEmptyId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !EVENT_ID.test(value)) {
    throw new ChargebackProgressError('INVALID_PROGRESS', `${field} must be a valid identifier`);
  }
  return value;
}

export class ChargebackProgressTracker {
  private readonly store: ChargebackProgressStore;
  private readonly now: () => number;
  private readonly onEvent?: ChargebackRecordEventSink;

  constructor(
    store: ChargebackProgressStore = new InMemoryChargebackProgressStore(),
    options: { now?: () => number; onEvent?: ChargebackRecordEventSink } = {},
  ) {
    this.store = store;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.onEvent = options.onEvent;
  }

  async start(input: StartChargebackProgressInput): Promise<{
    resumed: boolean;
    checkpoint: ChargebackProgressCheckpoint;
  }> {
    const recordId = assertNonEmptyId(input.recordId, 'recordId');
    const chargebackId = assertNonEmptyId(input.chargebackId, 'chargebackId');
    const transactionId = assertNonEmptyId(input.transactionId, 'transactionId');
    const merchantId = assertNonEmptyId(input.merchantId, 'merchantId');
    const processor = assertNonEmptyId(input.processor, 'processor');

    if (!Number.isFinite(input.amount) || input.amount <= 0) {
      throw new ChargebackProgressError('INVALID_PROGRESS', 'amount must be positive');
    }
    if (typeof input.currency !== 'string' || input.currency.trim().length !== 3) {
      throw new ChargebackProgressError('INVALID_PROGRESS', 'currency must be a 3-letter ISO code');
    }
    if (!Array.isArray(input.requiredEvidence) || input.requiredEvidence.length === 0) {
      throw new ChargebackProgressError('INVALID_PROGRESS', 'requiredEvidence must be non-empty');
    }

    const ts = input.now ?? this.now();
    const existing = await this.store.load(recordId);
    if (existing) {
      if (existing.processor !== processor) {
        throw new ChargebackProgressError(
          'PROCESSOR_MISMATCH',
          `Record ${recordId} belongs to another processor`,
          toCheckpoint(existing),
        );
      }
      if (ts > existing.resumableUntil && existing.status === 'collecting') {
        throw new ChargebackProgressError(
          'PROGRESS_EXPIRED',
          `Chargeback progress ${recordId} expired`,
          toCheckpoint(existing),
        );
      }
      const checkpoint = toCheckpoint(existing);
      emit(this.onEvent, {
        type: 'chargeback_record.progress_resumed',
        recordId,
        chargebackId: existing.chargebackId,
      });
      return { resumed: true, checkpoint };
    }

    const ttl = input.resumableTtlSeconds ?? DEFAULT_CHARGEBACK_RESUME_TTL_SECONDS;
    if (!Number.isInteger(ttl) || ttl <= 0) {
      throw new ChargebackProgressError('INVALID_PROGRESS', 'resumableTtlSeconds must be positive');
    }

    const dedupedRequired = Array.from(new Set(input.requiredEvidence));
    const record: ChargebackProgressRecord = {
      recordId,
      chargebackId,
      transactionId,
      merchantId,
      processor,
      amount: input.amount,
      currency: input.currency.toUpperCase(),
      reason: input.reason,
      requiredEvidence: dedupedRequired,
      steps: [],
      status: 'collecting',
      startedAt: ts,
      updatedAt: ts,
      resumableUntil: ts + ttl,
      version: 1,
    };

    await this.store.save(record, 0);
    emit(this.onEvent, {
      type: 'chargeback_record.progress_started',
      recordId,
      chargebackId,
    });
    return { resumed: false, checkpoint: toCheckpoint(record) };
  }

  async resume(recordId: string, processor?: string): Promise<ChargebackProgressCheckpoint> {
    const id = assertNonEmptyId(recordId, 'recordId');
    const existing = await this.store.load(id);
    if (!existing) {
      throw new ChargebackProgressError('PROGRESS_NOT_FOUND', `Chargeback progress ${id} not found`);
    }
    if (processor && existing.processor !== processor) {
      throw new ChargebackProgressError(
        'PROCESSOR_MISMATCH',
        `Record ${id} belongs to another processor`,
        toCheckpoint(existing),
      );
    }
    const checkpoint = toCheckpoint(existing);
    emit(this.onEvent, {
      type: 'chargeback_record.progress_resumed',
      recordId: id,
      chargebackId: existing.chargebackId,
    });
    return checkpoint;
  }

  async recordStep(input: RecordChargebackStepInput): Promise<{
    duplicate: boolean;
    checkpoint: ChargebackProgressCheckpoint;
  }> {
    const recordId = assertNonEmptyId(input.recordId, 'recordId');
    const processor = assertNonEmptyId(input.processor, 'processor');
    if (!Number.isInteger(input.sequence) || input.sequence < 1) {
      throw new ChargebackProgressError('INVALID_STEP', 'sequence must be a positive integer');
    }
    if (typeof input.fileHash !== 'string' || !SHA256_HEX.test(input.fileHash)) {
      throw new ChargebackProgressError('INVALID_STEP', 'fileHash must be a 64-char hex SHA-256 digest');
    }
    if (typeof input.description !== 'string' || input.description.trim().length === 0) {
      throw new ChargebackProgressError('INVALID_STEP', 'description is required');
    }

    const ts = input.now ?? this.now();
    const record = await this.store.load(recordId);
    if (!record) {
      throw new ChargebackProgressError('PROGRESS_NOT_FOUND', `Chargeback progress ${recordId} not found`);
    }
    if (record.processor !== processor) {
      throw new ChargebackProgressError(
        'PROCESSOR_MISMATCH',
        `Record ${recordId} belongs to another processor`,
        toCheckpoint(record),
      );
    }

    const existingStep = record.steps[input.sequence - 1];
    if (existingStep) {
      const same =
        existingStep.evidenceType === input.evidenceType &&
        existingStep.fileHash === input.fileHash &&
        existingStep.description === input.description.trim();
      if (!same) {
        throw new ChargebackProgressError(
          'STEP_CONFLICT',
          `Sequence ${input.sequence} already recorded with different payload`,
          toCheckpoint(record),
        );
      }
      emit(this.onEvent, {
        type: 'chargeback_record.step_replayed',
        recordId,
        chargebackId: record.chargebackId,
        sequence: input.sequence,
      });
      return { duplicate: true, checkpoint: toCheckpoint(record) };
    }

    if (record.status !== 'collecting') {
      throw new ChargebackProgressError(
        'PROGRESS_CLOSED',
        `Chargeback progress ${recordId} is ${record.status}`,
        toCheckpoint(record),
      );
    }
    if (ts > record.resumableUntil) {
      throw new ChargebackProgressError(
        'PROGRESS_EXPIRED',
        `Chargeback progress ${recordId} expired`,
        toCheckpoint(record),
      );
    }

    const expectedSequence = record.steps.length + 1;
    if (input.sequence !== expectedSequence) {
      throw new ChargebackProgressError(
        'OUT_OF_ORDER',
        `Expected sequence ${expectedSequence}, received ${input.sequence}`,
        toCheckpoint(record),
      );
    }

    const nextRecord: ChargebackProgressRecord = {
      ...record,
      steps: [
        ...record.steps,
        {
          sequence: input.sequence,
          evidenceType: input.evidenceType,
          fileHash: input.fileHash,
          description: input.description.trim(),
          recordedAt: ts,
        },
      ],
      updatedAt: ts,
      version: record.version + 1,
    };

    await this.store.save(nextRecord, record.version);
    emit(this.onEvent, {
      type: 'chargeback_record.step_recorded',
      recordId,
      chargebackId: nextRecord.chargebackId,
      sequence: input.sequence,
    });
    return { duplicate: false, checkpoint: toCheckpoint(nextRecord) };
  }

  async complete(input: CompleteChargebackProgressInput): Promise<{
    alreadySubmitted: boolean;
    chargeback: Chargeback;
    checkpoint: ChargebackProgressCheckpoint;
  }> {
    const recordId = assertNonEmptyId(input.recordId, 'recordId');
    const processor = assertNonEmptyId(input.processor, 'processor');
    const ts = input.now ?? this.now();

    const record = await this.store.load(recordId);
    if (!record) {
      throw new ChargebackProgressError('PROGRESS_NOT_FOUND', `Chargeback progress ${recordId} not found`);
    }
    if (record.processor !== processor) {
      throw new ChargebackProgressError(
        'PROCESSOR_MISMATCH',
        `Record ${recordId} belongs to another processor`,
        toCheckpoint(record),
      );
    }
    if (record.status === 'abandoned') {
      throw new ChargebackProgressError(
        'PROGRESS_CLOSED',
        `Chargeback progress ${recordId} is abandoned`,
        toCheckpoint(record),
      );
    }

    const checkpoint = toCheckpoint(record);
    if (!checkpoint.ready) {
      throw new ChargebackProgressError(
        'INCOMPLETE',
        `Missing required evidence: ${checkpoint.missing.join(', ')}`,
        checkpoint,
      );
    }

    if (record.status === 'submitted') {
      const existingCb = getChargeback(record.chargebackId);
      if (existingCb) {
        return { alreadySubmitted: true, chargeback: existingCb, checkpoint };
      }
    }

    if (ts > record.resumableUntil && record.status === 'collecting') {
      throw new ChargebackProgressError(
        'PROGRESS_EXPIRED',
        `Chargeback progress ${recordId} expired`,
        checkpoint,
      );
    }

    let cb = getChargeback(record.chargebackId);
    if (!cb) {
      cb = createChargeback({
        merchantId: record.merchantId,
        paymentId: record.transactionId,
        amount: record.amount,
        currency: record.currency,
        reason: record.reason,
      });
    }

    const actor = input.submittedBy?.trim() || record.processor;
    for (const step of record.steps) {
      submitEvidence(cb.id, {
        type: step.evidenceType,
        description: step.description,
        fileUrl: `sha256://${step.fileHash}`,
        submittedBy: actor,
      });
    }
    const updatedCb =
      cb.status === 'received' || cb.status === 'evidence_required'
        ? updateChargebackStatus(cb.id, 'evidence_submitted', actor)
        : cb;

    const nextRecord: ChargebackProgressRecord = {
      ...record,
      chargebackId: updatedCb.id,
      status: 'submitted',
      updatedAt: ts,
      version: record.version + 1,
    };

    await this.store.save(nextRecord, record.version);
    emit(this.onEvent, {
      type: 'chargeback_record.completed',
      recordId,
      chargebackId: updatedCb.id,
    });
    return {
      alreadySubmitted: false,
      chargeback: updatedCb,
      checkpoint: toCheckpoint(nextRecord),
    };
  }
}

export function verifyChargebackWebhookSignature(
  rawBody: string,
  headerValue: string | undefined,
  secret: string,
  nowSeconds: number,
  toleranceSeconds = CHARGEBACK_SIGNATURE_TOLERANCE_SECONDS,
): { ok: true; timestamp: number } | { ok: false; reason: string } {
  if (secret.length < MIN_CHARGEBACK_WEBHOOK_SECRET_LENGTH) {
    return { ok: false, reason: 'Webhook secret is misconfigured' };
  }
  if (!headerValue || typeof headerValue !== 'string') {
    return { ok: false, reason: 'Missing signature header' };
  }

  let timestampStr = '';
  let signatureHex = '';
  for (const part of headerValue.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't') timestampStr = v ?? '';
    if (k === 'v1') signatureHex = v ?? '';
  }

  const timestamp = Number(timestampStr);
  if (!Number.isInteger(timestamp) || timestamp <= 0 || !HEX64.test(signatureHex)) {
    return { ok: false, reason: 'Malformed signature header' };
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, reason: 'Signature timestamp outside tolerance window' };
  }

  const expectedHex = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(signatureHex, 'hex');
  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    return { ok: false, reason: 'Invalid webhook signature' };
  }

  return { ok: true, timestamp };
}

function findSensitiveKey(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findSensitiveKey(item);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      if (SENSITIVE_KEYS.has(key.toLowerCase())) {
        return key;
      }
      const found = findSensitiveKey(nested);
      if (found) return found;
    }
  }
  return null;
}

export class ChargebackRecordWebhookHandler {
  private readonly secret: string;
  private readonly tracker: ChargebackProgressTracker;
  private readonly now: () => number;
  private readonly onEvent?: ChargebackRecordEventSink;
  private readonly processedEvents = new Map<string, ChargebackWebhookResult>();

  constructor(options: ChargebackWebhookOptions) {
    if (options.secret.length < MIN_CHARGEBACK_WEBHOOK_SECRET_LENGTH) {
      throw new Error(`Webhook secret must be at least ${MIN_CHARGEBACK_WEBHOOK_SECRET_LENGTH} chars`);
    }
    this.secret = options.secret;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.onEvent = options.onEvent;
    this.tracker =
      options.tracker ??
      new ChargebackProgressTracker(new InMemoryChargebackProgressStore(), {
        now: this.now,
        onEvent: this.onEvent,
      });
  }

  async handle(rawBody: string, signatureHeader: string | undefined): Promise<ChargebackWebhookResult> {
    if (Buffer.byteLength(rawBody, 'utf8') > MAX_CHARGEBACK_WEBHOOK_BODY_BYTES) {
      return { status: 413, body: { error: 'PAYLOAD_TOO_LARGE' } };
    }

    const sig = verifyChargebackWebhookSignature(rawBody, signatureHeader, this.secret, this.now());
    if (!sig.ok) {
      emit(this.onEvent, { type: 'chargeback_record.webhook_rejected', reason: sig.reason });
      return { status: 401, body: { error: 'INVALID_SIGNATURE', message: sig.reason } };
    }

    let parsed: ChargebackWebhookEvent;
    try {
      parsed = JSON.parse(rawBody) as ChargebackWebhookEvent;
    } catch {
      return { status: 400, body: { error: 'INVALID_JSON' } };
    }

    if (!parsed || typeof parsed.id !== 'string' || !EVENT_ID.test(parsed.id) || typeof parsed.type !== 'string' || !parsed.data || typeof parsed.data !== 'object') {
      return { status: 400, body: { error: 'INVALID_EVENT' } };
    }

    const sensitive = findSensitiveKey(parsed.data);
    if (sensitive) {
      emit(this.onEvent, { type: 'chargeback_record.webhook_rejected', reason: `Sensitive field: ${sensitive}` });
      return { status: 422, body: { error: 'SENSITIVE_FIELD_FORBIDDEN', field: sensitive } };
    }

    const cached = this.processedEvents.get(parsed.id);
    if (cached) {
      return { status: cached.status, duplicate: true, body: { ...cached.body } };
    }

    let result: ChargebackWebhookResult;
    let shouldCache = true;

    try {
      if (parsed.type === 'chargeback.record.started') {
        const res = await this.tracker.start(parsed.data as unknown as StartChargebackProgressInput);
        result = { status: 200, body: { resumed: res.resumed, checkpoint: res.checkpoint } };
      } else if (parsed.type === 'chargeback.record.step_recorded') {
        const res = await this.tracker.recordStep(parsed.data as unknown as RecordChargebackStepInput);
        result = { status: 200, duplicate: res.duplicate, body: { checkpoint: res.checkpoint } };
      } else if (parsed.type === 'chargeback.record.completed') {
        const res = await this.tracker.complete(parsed.data as unknown as CompleteChargebackProgressInput);
        result = {
          status: 200,
          body: {
            alreadySubmitted: res.alreadySubmitted,
            chargebackId: res.chargeback.id,
            checkpoint: res.checkpoint,
          },
        };
      } else {
        result = { status: 400, body: { error: 'UNSUPPORTED_EVENT_TYPE', type: parsed.type } };
      }
    } catch (err) {
      if (err instanceof ChargebackProgressError) {
        if (err.code === 'OUT_OF_ORDER' || err.code === 'CONFLICT' || err.code === 'INCOMPLETE') {
          shouldCache = false;
        }
        result = {
          status: CHARGEBACK_PROGRESS_HTTP_STATUS[err.code],
          body: {
            error: err.code,
            message: err.message,
            ...(err.checkpoint ? { checkpoint: err.checkpoint } : {}),
          },
        };
      } else {
        shouldCache = false;
        result = { status: 500, body: { error: 'INTERNAL_ERROR' } };
      }
    }

    if (shouldCache) {
      this.processedEvents.set(parsed.id, result);
    }
    return result;
  }
}
