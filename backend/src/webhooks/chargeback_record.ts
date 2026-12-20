/**
 * Chargeback record webhook receiver with resumable progress (#1735).
 *
 * Payment networks and processors deliver chargeback lifecycle updates and
 * evidence uploads incrementally across multiple webhooks. The receiver:
 *
 * 1. Verifies an HMAC-SHA256 signature (`x-chargeback-signature: t=<unix>,v1=<hex>`)
 *    with constant-time comparison, key rotation support, and replay-window bounds.
 * 2. Refuses payloads carrying raw cardholder or identity fields at any depth
 *    (`422 SENSITIVE_FIELD_REJECTED`); evidence is tracked strictly by SHA-256 hash.
 * 3. Maintains a resumable progress checkpoint (`nextSequence`, `collected`,
 *    `missing`, `ready`, `resumableUntil`, `version`) so interrupted or retried
 *    evidence workflows resume from the exact next step without restarting.
 * 4. Emits structured JSON `chargeback_record.*` observability events and metrics.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const CHARGEBACK_SIGNATURE_HEADER = 'x-chargeback-signature';
export const CHARGEBACK_SIGNATURE_TOLERANCE_SECONDS = 300;
export const MIN_CHARGEBACK_SECRET_LENGTH = 32;
export const MAX_CHARGEBACK_BODY_BYTES = 32 * 1024;
export const DEFAULT_CHARGEBACK_RESUMABLE_TTL_SECONDS = 7 * 24 * 60 * 60;

export const CHARGEBACK_EVIDENCE_TYPES = [
  'receipt',
  'delivery_proof',
  'customer_communication',
  'terms_of_service',
  'refund_policy',
  'network_log',
] as const;

export type ChargebackEvidenceType = (typeof CHARGEBACK_EVIDENCE_TYPES)[number];

export type ChargebackStatus = 'collecting' | 'submitted' | 'won' | 'lost' | 'withdrawn';

export interface ChargebackEvidenceStep {
  sequence: number;
  evidenceType: ChargebackEvidenceType;
  sha256: string;
  label?: string;
  recordedAt: number;
}

export interface ChargebackRecord {
  chargebackId: string;
  paymentId: string;
  merchantId: string;
  reasonCode: string;
  amountMinor: number;
  currency: string;
  requiredEvidence: ChargebackEvidenceType[];
  steps: ChargebackEvidenceStep[];
  status: ChargebackStatus;
  startedAt: number;
  updatedAt: number;
  resumableUntil: number;
  submittedAt: number | null;
  resolvedAt: number | null;
  version: number;
}

export interface ChargebackCheckpoint {
  chargebackId: string;
  paymentId: string;
  merchantId: string;
  status: ChargebackStatus;
  nextSequence: number;
  collected: ChargebackEvidenceType[];
  missing: ChargebackEvidenceType[];
  ready: boolean;
  resumableUntil: number;
  version: number;
}

export type ChargebackErrorCode =
  | 'WEBHOOK_UNCONFIGURED'
  | 'INVALID_SIGNATURE'
  | 'REQUEST_TOO_LARGE'
  | 'INVALID_JSON'
  | 'INVALID_EVENT'
  | 'SENSITIVE_FIELD_REJECTED'
  | 'CHARGEBACK_NOT_FOUND'
  | 'CHARGEBACK_CONFLICT'
  | 'CHARGEBACK_CLOSED'
  | 'PROGRESS_EXPIRED'
  | 'OUT_OF_ORDER'
  | 'STEP_CONFLICT'
  | 'INCOMPLETE';

export const CHARGEBACK_ERROR_STATUS: Record<ChargebackErrorCode, ChargebackWebhookStatus> = {
  WEBHOOK_UNCONFIGURED: 503,
  INVALID_SIGNATURE: 401,
  REQUEST_TOO_LARGE: 413,
  INVALID_JSON: 400,
  INVALID_EVENT: 422,
  SENSITIVE_FIELD_REJECTED: 422,
  CHARGEBACK_NOT_FOUND: 404,
  CHARGEBACK_CONFLICT: 409,
  CHARGEBACK_CLOSED: 409,
  PROGRESS_EXPIRED: 410,
  OUT_OF_ORDER: 409,
  STEP_CONFLICT: 409,
  INCOMPLETE: 422,
};

export class ChargebackProgressError extends Error {
  readonly code: ChargebackErrorCode;
  readonly status: ChargebackWebhookStatus;
  readonly details: Record<string, unknown>;

  constructor(
    code: ChargebackErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ChargebackProgressError';
    this.code = code;
    this.status = CHARGEBACK_ERROR_STATUS[code];
    this.details = details;
  }
}

export type ChargebackWebhookStatus = 200 | 400 | 401 | 404 | 409 | 410 | 413 | 422 | 503;

export interface ChargebackWebhookResult {
  status: ChargebackWebhookStatus;
  duplicate?: boolean;
  body: Record<string, unknown>;
}

export interface ChargebackMetrics {
  received: number;
  invalidSignature: number;
  duplicates: number;
  invalid: number;
  applied: Record<string, number>;
  refused: Record<string, number>;
}

export interface ChargebackProgressStore {
  load(chargebackId: string): Promise<ChargebackRecord | null>;
  list(filter?: { status?: ChargebackStatus; merchantId?: string }): Promise<ChargebackRecord[]>;
  save(record: ChargebackRecord, expectedVersion: number | null): Promise<void>;
}

function cloneRecord(record: ChargebackRecord): ChargebackRecord {
  return {
    ...record,
    requiredEvidence: [...record.requiredEvidence],
    steps: record.steps.map((step) => ({ ...step })),
  };
}

export class InMemoryChargebackProgressStore implements ChargebackProgressStore {
  private readonly records = new Map<string, ChargebackRecord>();

  async load(chargebackId: string): Promise<ChargebackRecord | null> {
    const record = this.records.get(chargebackId);
    return record ? cloneRecord(record) : null;
  }

  async list(filter: { status?: ChargebackStatus; merchantId?: string } = {}): Promise<ChargebackRecord[]> {
    const results: ChargebackRecord[] = [];
    for (const record of this.records.values()) {
      if (filter.status && record.status !== filter.status) continue;
      if (filter.merchantId && record.merchantId !== filter.merchantId) continue;
      results.push(cloneRecord(record));
    }
    results.sort((a, b) => a.startedAt - b.startedAt || a.chargebackId.localeCompare(b.chargebackId));
    return results;
  }

  async save(record: ChargebackRecord, expectedVersion: number | null): Promise<void> {
    const existing = this.records.get(record.chargebackId);
    if (expectedVersion === null) {
      if (existing) {
        throw new ChargebackProgressError('CHARGEBACK_CONFLICT', 'chargeback record already exists');
      }
    } else if (!existing || existing.version !== expectedVersion) {
      throw new ChargebackProgressError('CHARGEBACK_CONFLICT', 'concurrent modification detected');
    }
    this.records.set(record.chargebackId, cloneRecord(record));
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const CURRENCY = /^[A-Z]{3,6}$/;
const EVIDENCE_SET = new Set<string>(CHARGEBACK_EVIDENCE_TYPES);
const SENSITIVE_KEYS = new Set([
  'pan',
  'cardnumber',
  'card_number',
  'cvv',
  'cvc',
  'ssn',
  'accountnumber',
  'account_number',
  'routingnumber',
  'routing_number',
  'iban',
  'rawevidence',
  'raw_evidence',
  'documentbytes',
  'document_bytes',
]);

function findSensitiveField(value: unknown, depth = 0): string | null {
  if (depth > 16 || value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findSensitiveField(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (SENSITIVE_KEYS.has(normalized)) return key;
    const found = findSensitiveField(nested, depth + 1);
    if (found) return found;
  }
  return null;
}

export function buildChargebackCheckpoint(record: ChargebackRecord): ChargebackCheckpoint {
  const collectedSet = new Set<ChargebackEvidenceType>(record.steps.map((s) => s.evidenceType));
  const collected = [...collectedSet];
  const missing = record.requiredEvidence.filter((req) => !collectedSet.has(req));
  return {
    chargebackId: record.chargebackId,
    paymentId: record.paymentId,
    merchantId: record.merchantId,
    status: record.status,
    nextSequence: record.steps.length + 1,
    collected,
    missing,
    ready: missing.length === 0,
    resumableUntil: record.resumableUntil,
    version: record.version,
  };
}

export interface OpenChargebackInput {
  chargebackId: string;
  paymentId: string;
  merchantId: string;
  reasonCode: string;
  amountMinor: number;
  currency: string;
  requiredEvidence: readonly ChargebackEvidenceType[];
  resumableUntil?: number;
}

export interface AttachEvidenceInput {
  chargebackId: string;
  sequence: number;
  evidenceType: ChargebackEvidenceType;
  sha256: string;
  label?: string;
}

export class ChargebackProgressTracker {
  readonly store: ChargebackProgressStore;
  private readonly nowSeconds: () => number;

  constructor(options: { store?: ChargebackProgressStore; nowSeconds?: () => number } = {}) {
    this.store = options.store ?? new InMemoryChargebackProgressStore();
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  }

  async open(input: OpenChargebackInput): Promise<{ checkpoint: ChargebackCheckpoint; resumed: boolean }> {
    if (!SAFE_ID.test(input.chargebackId) || !SAFE_ID.test(input.paymentId) || !SAFE_ID.test(input.merchantId)) {
      throw new ChargebackProgressError('INVALID_EVENT', 'chargebackId, paymentId, and merchantId must be valid identifiers');
    }
    if (!SAFE_ID.test(input.reasonCode)) {
      throw new ChargebackProgressError('INVALID_EVENT', 'reasonCode must be a valid identifier');
    }
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new ChargebackProgressError('INVALID_EVENT', 'amountMinor must be a positive safe integer');
    }
    const currency = input.currency.trim().toUpperCase();
    if (!CURRENCY.test(currency)) {
      throw new ChargebackProgressError('INVALID_EVENT', 'currency must be a valid 3-6 letter code');
    }
    const dedupedRequired = [...new Set(input.requiredEvidence)];
    if (dedupedRequired.length === 0 || dedupedRequired.some((t) => !EVIDENCE_SET.has(t))) {
      throw new ChargebackProgressError('INVALID_EVENT', 'requiredEvidence must contain valid evidence types');
    }

    const existing = await this.store.load(input.chargebackId);
    if (existing) {
      if (existing.paymentId !== input.paymentId || existing.merchantId !== input.merchantId) {
        throw new ChargebackProgressError(
          'CHARGEBACK_CONFLICT',
          'chargebackId already exists for a different payment or merchant',
        );
      }
      return { checkpoint: buildChargebackCheckpoint(existing), resumed: true };
    }

    const now = this.nowSeconds();
    const resumableUntil = input.resumableUntil ?? now + DEFAULT_CHARGEBACK_RESUMABLE_TTL_SECONDS;
    if (!Number.isFinite(resumableUntil) || resumableUntil <= now) {
      throw new ChargebackProgressError('INVALID_EVENT', 'resumableUntil must be in the future');
    }

    const record: ChargebackRecord = {
      chargebackId: input.chargebackId,
      paymentId: input.paymentId,
      merchantId: input.merchantId,
      reasonCode: input.reasonCode,
      amountMinor: input.amountMinor,
      currency,
      requiredEvidence: dedupedRequired,
      steps: [],
      status: 'collecting',
      startedAt: now,
      updatedAt: now,
      resumableUntil,
      submittedAt: null,
      resolvedAt: null,
      version: 1,
    };
    await this.store.save(record, null);
    return { checkpoint: buildChargebackCheckpoint(record), resumed: false };
  }

  async attachEvidence(input: AttachEvidenceInput): Promise<{ checkpoint: ChargebackCheckpoint; duplicate: boolean }> {
    if (!SAFE_ID.test(input.chargebackId)) {
      throw new ChargebackProgressError('INVALID_EVENT', 'invalid chargebackId');
    }
    if (!Number.isSafeInteger(input.sequence) || input.sequence < 1) {
      throw new ChargebackProgressError('INVALID_EVENT', 'sequence must be an integer >= 1');
    }
    if (!EVIDENCE_SET.has(input.evidenceType)) {
      throw new ChargebackProgressError('INVALID_EVENT', `unsupported evidenceType "${String(input.evidenceType)}"`);
    }
    const sha256 = input.sha256.trim().toLowerCase();
    if (!HEX64.test(sha256)) {
      throw new ChargebackProgressError('INVALID_EVENT', 'sha256 must be a 64-character lowercase hex digest');
    }

    const record = await this.store.load(input.chargebackId);
    if (!record) {
      throw new ChargebackProgressError('CHARGEBACK_NOT_FOUND', `chargeback ${input.chargebackId} not found`);
    }

    const existingStep = record.steps[input.sequence - 1];
    if (existingStep) {
      if (existingStep.evidenceType === input.evidenceType && existingStep.sha256 === sha256) {
        return { checkpoint: buildChargebackCheckpoint(record), duplicate: true };
      }
      throw new ChargebackProgressError(
        'STEP_CONFLICT',
        `sequence ${input.sequence} already recorded with different evidence`,
        { expectedSequence: record.steps.length + 1, sequence: input.sequence },
      );
    }

    if (record.status !== 'collecting') {
      throw new ChargebackProgressError(
        'CHARGEBACK_CLOSED',
        `chargeback ${record.chargebackId} is already ${record.status}`,
        { status: record.status },
      );
    }

    const now = this.nowSeconds();
    if (now > record.resumableUntil) {
      throw new ChargebackProgressError(
        'PROGRESS_EXPIRED',
        `chargeback ${record.chargebackId} resumable window expired at ${record.resumableUntil}`,
        { resumableUntil: record.resumableUntil },
      );
    }

    const expectedSequence = record.steps.length + 1;
    if (input.sequence !== expectedSequence) {
      throw new ChargebackProgressError(
        'OUT_OF_ORDER',
        `expected sequence ${expectedSequence} but received ${input.sequence}`,
        { expectedSequence, receivedSequence: input.sequence },
      );
    }

    const updated: ChargebackRecord = {
      ...record,
      steps: [
        ...record.steps,
        {
          sequence: input.sequence,
          evidenceType: input.evidenceType,
          sha256,
          ...(input.label ? { label: input.label.slice(0, 120) } : {}),
          recordedAt: now,
        },
      ],
      updatedAt: now,
      version: record.version + 1,
    };
    await this.store.save(updated, record.version);
    return { checkpoint: buildChargebackCheckpoint(updated), duplicate: false };
  }

  async submit(chargebackId: string): Promise<{ checkpoint: ChargebackCheckpoint; duplicate: boolean }> {
    const record = await this.store.load(chargebackId);
    if (!record) {
      throw new ChargebackProgressError('CHARGEBACK_NOT_FOUND', `chargeback ${chargebackId} not found`);
    }
    if (record.status === 'submitted') {
      return { checkpoint: buildChargebackCheckpoint(record), duplicate: true };
    }
    if (record.status !== 'collecting') {
      throw new ChargebackProgressError('CHARGEBACK_CLOSED', `chargeback ${chargebackId} is ${record.status}`);
    }

    const now = this.nowSeconds();
    if (now > record.resumableUntil) {
      throw new ChargebackProgressError('PROGRESS_EXPIRED', `chargeback ${chargebackId} resumable window expired`);
    }

    const checkpoint = buildChargebackCheckpoint(record);
    if (!checkpoint.ready) {
      throw new ChargebackProgressError(
        'INCOMPLETE',
        `missing required evidence: ${checkpoint.missing.join(', ')}`,
        { missing: checkpoint.missing, nextSequence: checkpoint.nextSequence },
      );
    }

    const updated: ChargebackRecord = {
      ...record,
      status: 'submitted',
      submittedAt: now,
      updatedAt: now,
      version: record.version + 1,
    };
    await this.store.save(updated, record.version);
    return { checkpoint: buildChargebackCheckpoint(updated), duplicate: false };
  }

  async resolve(
    chargebackId: string,
    outcome: 'won' | 'lost' | 'withdrawn',
  ): Promise<{ checkpoint: ChargebackCheckpoint; duplicate: boolean }> {
    const record = await this.store.load(chargebackId);
    if (!record) {
      throw new ChargebackProgressError('CHARGEBACK_NOT_FOUND', `chargeback ${chargebackId} not found`);
    }
    if (record.status === outcome) {
      return { checkpoint: buildChargebackCheckpoint(record), duplicate: true };
    }
    if (record.status === 'won' || record.status === 'lost' || record.status === 'withdrawn') {
      throw new ChargebackProgressError('CHARGEBACK_CLOSED', `chargeback ${chargebackId} already resolved as ${record.status}`);
    }
    const now = this.nowSeconds();
    const updated: ChargebackRecord = {
      ...record,
      status: outcome,
      resolvedAt: now,
      updatedAt: now,
      version: record.version + 1,
    };
    await this.store.save(updated, record.version);
    return { checkpoint: buildChargebackCheckpoint(updated), duplicate: false };
  }

  async checkpoint(chargebackId: string): Promise<{ record: ChargebackRecord; checkpoint: ChargebackCheckpoint }> {
    const record = await this.store.load(chargebackId);
    if (!record) {
      throw new ChargebackProgressError('CHARGEBACK_NOT_FOUND', `chargeback ${chargebackId} not found`);
    }
    return { record, checkpoint: buildChargebackCheckpoint(record) };
  }
}

export function parseChargebackWebhookSecrets(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length >= MIN_CHARGEBACK_SECRET_LENGTH);
}

export function signChargebackWebhookPayload(
  secret: string,
  rawBody: string,
  timestampSeconds: number,
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestampSeconds}.${rawBody}`)
    .digest('hex');
  return `t=${timestampSeconds},v1=${digest}`;
}

function parseSignatureHeader(header: string | undefined): { timestamp: number; signatures: string[] } | null {
  if (!header) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === 't' && /^\d+$/.test(val)) {
      timestamp = Number(val);
    } else if (key === 'v1' && HEX64.test(val)) {
      signatures.push(val);
    }
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

export interface ChargebackWebhookReceiverOptions {
  secrets?: readonly string[];
  tracker?: ChargebackProgressTracker;
  nowSeconds?: () => number;
  toleranceSeconds?: number;
  maxRememberedEvents?: number;
  log?: (line: string) => void;
}

const RETRYABLE_REFUSALS = new Set<ChargebackErrorCode>(['OUT_OF_ORDER', 'CHARGEBACK_CONFLICT']);

export class ChargebackWebhookReceiver {
  private readonly secrets: readonly string[];
  readonly tracker: ChargebackProgressTracker;
  private readonly nowSeconds: () => number;
  private readonly toleranceSeconds: number;
  private readonly maxRememberedEvents: number;
  private readonly log: (line: string) => void;
  private readonly processed = new Map<string, ChargebackWebhookResult>();
  readonly metrics: ChargebackMetrics = {
    received: 0,
    invalidSignature: 0,
    duplicates: 0,
    invalid: 0,
    applied: {},
    refused: {},
  };

  constructor(options: ChargebackWebhookReceiverOptions = {}) {
    this.secrets = options.secrets ?? parseChargebackWebhookSecrets(process.env.CHARGEBACK_WEBHOOK_SECRETS);
    this.nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
    this.tracker = options.tracker ?? new ChargebackProgressTracker({ nowSeconds: this.nowSeconds });
    this.toleranceSeconds = options.toleranceSeconds ?? CHARGEBACK_SIGNATURE_TOLERANCE_SECONDS;
    this.maxRememberedEvents = options.maxRememberedEvents ?? 1000;
    this.log = options.log ?? ((line) => console.info(line));
  }

  private emit(event: string, fields: Record<string, unknown>): void {
    try {
      this.log(JSON.stringify({ service: 'chargeback-record-webhook', event, ...fields }));
    } catch {
      // Telemetry failures must never fail webhook processing.
    }
  }

  private verifySignature(rawBody: string, header: string | undefined): boolean {
    const parsed = parseSignatureHeader(header);
    if (!parsed) return false;
    const skew = Math.abs(this.nowSeconds() - parsed.timestamp);
    if (skew > this.toleranceSeconds) return false;

    for (const secret of this.secrets) {
      const expected = createHmac('sha256', secret)
        .update(`${parsed.timestamp}.${rawBody}`)
        .digest();
      for (const candidate of parsed.signatures) {
        const actual = Buffer.from(candidate, 'hex');
        if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
          return true;
        }
      }
    }
    return false;
  }

  private remember(eventId: string, result: ChargebackWebhookResult): void {
    if (this.processed.size >= this.maxRememberedEvents) {
      const oldest = this.processed.keys().next().value;
      if (oldest !== undefined) this.processed.delete(oldest);
    }
    this.processed.set(eventId, result);
  }

  async handle(rawBody: string, signatureHeader: string | undefined): Promise<ChargebackWebhookResult> {
    this.metrics.received += 1;

    if (this.secrets.length === 0) {
      this.metrics.refused.WEBHOOK_UNCONFIGURED = (this.metrics.refused.WEBHOOK_UNCONFIGURED ?? 0) + 1;
      this.emit('chargeback_record.refused', { code: 'WEBHOOK_UNCONFIGURED' });
      return { status: 503, body: { error: { code: 'WEBHOOK_UNCONFIGURED', message: 'webhook secret not configured' } } };
    }

    if (Buffer.byteLength(rawBody, 'utf8') > MAX_CHARGEBACK_BODY_BYTES) {
      this.metrics.refused.REQUEST_TOO_LARGE = (this.metrics.refused.REQUEST_TOO_LARGE ?? 0) + 1;
      this.emit('chargeback_record.refused', { code: 'REQUEST_TOO_LARGE' });
      return { status: 413, body: { error: { code: 'REQUEST_TOO_LARGE', message: 'payload exceeds maximum size' } } };
    }

    if (!this.verifySignature(rawBody, signatureHeader)) {
      this.metrics.invalidSignature += 1;
      this.emit('chargeback_record.signature_rejected', {});
      return { status: 401, body: { error: { code: 'INVALID_SIGNATURE', message: 'invalid or expired signature' } } };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      this.metrics.invalid += 1;
      this.emit('chargeback_record.refused', { code: 'INVALID_JSON' });
      return { status: 400, body: { error: { code: 'INVALID_JSON', message: 'malformed JSON body' } } };
    }

    const sensitive = findSensitiveField(parsed);
    if (sensitive) {
      this.metrics.refused.SENSITIVE_FIELD_REJECTED = (this.metrics.refused.SENSITIVE_FIELD_REJECTED ?? 0) + 1;
      this.emit('chargeback_record.refused', { code: 'SENSITIVE_FIELD_REJECTED', field: sensitive });
      return {
        status: 422,
        body: { error: { code: 'SENSITIVE_FIELD_REJECTED', message: `raw sensitive field "${sensitive}" is not permitted` } },
      };
    }

    if (typeof parsed !== 'object' || parsed === null) {
      this.metrics.invalid += 1;
      return { status: 422, body: { error: { code: 'INVALID_EVENT', message: 'event must be an object' } } };
    }

    const { id, type, data } = parsed as Record<string, unknown>;
    if (typeof id !== 'string' || !SAFE_ID.test(id) || typeof type !== 'string' || typeof data !== 'object' || data === null) {
      this.metrics.invalid += 1;
      return { status: 422, body: { error: { code: 'INVALID_EVENT', message: 'event requires id, type, and data' } } };
    }

    const cached = this.processed.get(id);
    if (cached) {
      this.metrics.duplicates += 1;
      this.emit('chargeback_record.duplicate', { eventId: id, type });
      return { ...cached, duplicate: true };
    }

    const payload = data as Record<string, unknown>;
    try {
      let result: ChargebackWebhookResult;
      if (type === 'chargeback.opened') {
        const opened = await this.tracker.open({
          chargebackId: String(payload.chargebackId ?? ''),
          paymentId: String(payload.paymentId ?? ''),
          merchantId: String(payload.merchantId ?? ''),
          reasonCode: String(payload.reasonCode ?? ''),
          amountMinor: Number(payload.amountMinor),
          currency: String(payload.currency ?? ''),
          requiredEvidence: Array.isArray(payload.requiredEvidence)
            ? (payload.requiredEvidence as ChargebackEvidenceType[])
            : [],
          ...(payload.resumableUntil !== undefined ? { resumableUntil: Number(payload.resumableUntil) } : {}),
        });
        result = { status: 200, body: { eventId: id, type, resumed: opened.resumed, checkpoint: opened.checkpoint } };
      } else if (type === 'chargeback.evidence_attached') {
        const attached = await this.tracker.attachEvidence({
          chargebackId: String(payload.chargebackId ?? ''),
          sequence: Number(payload.sequence),
          evidenceType: String(payload.evidenceType ?? '') as ChargebackEvidenceType,
          sha256: String(payload.sha256 ?? ''),
          ...(typeof payload.label === 'string' ? { label: payload.label } : {}),
        });
        result = {
          status: 200,
          duplicate: attached.duplicate,
          body: { eventId: id, type, checkpoint: attached.checkpoint },
        };
      } else if (type === 'chargeback.submitted') {
        const submitted = await this.tracker.submit(String(payload.chargebackId ?? ''));
        result = {
          status: 200,
          duplicate: submitted.duplicate,
          body: { eventId: id, type, checkpoint: submitted.checkpoint },
        };
      } else if (type === 'chargeback.resolved') {
        const outcome = String(payload.outcome ?? '');
        if (outcome !== 'won' && outcome !== 'lost' && outcome !== 'withdrawn') {
          throw new ChargebackProgressError('INVALID_EVENT', 'outcome must be won, lost, or withdrawn');
        }
        const resolved = await this.tracker.resolve(String(payload.chargebackId ?? ''), outcome);
        result = {
          status: 200,
          duplicate: resolved.duplicate,
          body: { eventId: id, type, checkpoint: resolved.checkpoint },
        };
      } else {
        this.metrics.invalid += 1;
        this.emit('chargeback_record.unknown_event', { eventId: id, type });
        return { status: 400, body: { error: { code: 'INVALID_EVENT', message: `unknown event type "${type}"` } } };
      }

      this.metrics.applied[type] = (this.metrics.applied[type] ?? 0) + 1;
      this.remember(id, result);
      this.emit('chargeback_record.applied', {
        eventId: id,
        type,
        chargebackId: (result.body.checkpoint as ChargebackCheckpoint).chargebackId,
        nextSequence: (result.body.checkpoint as ChargebackCheckpoint).nextSequence,
      });
      return result;
    } catch (error) {
      if (error instanceof ChargebackProgressError) {
        this.metrics.refused[error.code] = (this.metrics.refused[error.code] ?? 0) + 1;
        const result: ChargebackWebhookResult = {
          status: error.status,
          body: { error: { code: error.code, message: error.message, ...error.details } },
        };
        if (!RETRYABLE_REFUSALS.has(error.code)) {
          this.remember(id, result);
        }
        this.emit('chargeback_record.refused', { eventId: id, type, code: error.code });
        return result;
      }
      throw error;
    }
  }
}
