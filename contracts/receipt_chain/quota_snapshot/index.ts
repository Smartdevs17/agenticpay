/**
 * Signed quota snapshots with a hash-chained audit trail (#1742).
 *
 * A quota snapshot captures a tenant's usage for every API key in one weekly
 * quota window. Each snapshot is appended to an audit chain whose digest
 * commits to the previous snapshot's digest, and that digest is signed with an
 * HMAC-SHA256 key from a key ring. Editing, removing, reordering or forging a
 * snapshot breaks verification, so quota figures shown to users or used for
 * billing can be audited after the fact.
 *
 * The key ring holds one active key (signs new snapshots) plus any keys still
 * trusted for verification, which allows rotation without an outage. See
 * README.md for configuration, rotation and verification guidance.
 */

import {
  MAX_QUOTA_SNAPSHOT_KEYS,
  QUOTA_SNAPSHOT_FORMAT,
  QUOTA_SNAPSHOT_GENESIS_DIGEST,
  type QuotaSnapshot,
  type QuotaSnapshotAuditEntry,
  type QuotaSnapshotChainAnchor,
  type QuotaSnapshotErrorCode,
  type QuotaSnapshotEvent,
  type QuotaSnapshotInput,
  type QuotaSnapshotKeyUsage,
  type QuotaSnapshotMetrics,
  type QuotaSnapshotVerification,
} from '../../../packages/payment-types/quota_snapshot';

export * from '../../../packages/payment-types/quota_snapshot';

export const QUOTA_SNAPSHOT_DIGEST_CONTEXT = 'agenticpay.quota-snapshot.digest.v1\n';
export const QUOTA_SNAPSHOT_SIGNING_CONTEXT = 'agenticpay.quota-snapshot.signature.v1\n';
export const MIN_QUOTA_SNAPSHOT_SECRET_BYTES = 32;

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KID = /^[A-Za-z0-9._-]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;

const SNAPSHOT_FIELDS = ['format', 'tenantId', 'sequence', 'capturedAt', 'weekStart', 'resetsAt', 'keys'] as const;
const INPUT_FIELDS = ['tenantId', 'capturedAt', 'weekStart', 'resetsAt', 'keys'] as const;
const KEY_USAGE_FIELDS = ['keyId', 'cap', 'used', 'remaining'] as const;
const ENTRY_FIELDS = ['snapshot', 'previousDigest', 'digest', 'kid', 'signature'] as const;

export class QuotaSnapshotError extends Error {
  readonly code: QuotaSnapshotErrorCode;

  constructor(code: QuotaSnapshotErrorCode, message: string) {
    super(message);
    this.name = 'QuotaSnapshotError';
    this.code = code;
  }
}

function fail(code: QuotaSnapshotErrorCode, message: string): never {
  throw new QuotaSnapshotError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === fields.length && fields.every((field) => field in value);
}

// ---------------------------------------------------------------------------
// Key ring
// ---------------------------------------------------------------------------

export interface QuotaSnapshotKeyRing {
  activeKid: string;
  /** Keys accepted for verification, active one included. */
  keys: ReadonlyMap<string, CryptoKey>;
}

export interface QuotaSnapshotKeyEnv {
  /** `kid:base64secret,kid:base64secret` — every key still trusted for verification. */
  QUOTA_SNAPSHOT_KEYS?: string;
  /** The kid new snapshots are signed with; must be listed in QUOTA_SNAPSHOT_KEYS. */
  QUOTA_SNAPSHOT_ACTIVE_KID?: string;
}

/**
 * Parse the key ring from env. Secrets are never echoed in errors. A missing or
 * inconsistent ring fails closed: no key ring, no signed snapshots.
 */
export async function parseQuotaSnapshotKeyRing(env: QuotaSnapshotKeyEnv): Promise<QuotaSnapshotKeyRing> {
  const raw = env?.QUOTA_SNAPSHOT_KEYS?.trim();
  const activeKid = env?.QUOTA_SNAPSHOT_ACTIVE_KID?.trim();
  if (!raw || !activeKid) fail('KEYRING_INVALID', 'QUOTA_SNAPSHOT_KEYS and QUOTA_SNAPSHOT_ACTIVE_KID are required');

  const keys = new Map<string, CryptoKey>();
  for (const entry of raw.split(',')) {
    const separator = entry.indexOf(':');
    const kid = entry.slice(0, separator).trim();
    const secret = entry.slice(separator + 1).trim();
    if (separator <= 0 || !KID.test(kid)) fail('KEYRING_INVALID', 'every QUOTA_SNAPSHOT_KEYS entry must be kid:base64secret');
    if (keys.has(kid)) fail('KEYRING_INVALID', `kid ${kid} is listed twice`);
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = base64Decode(secret);
    } catch {
      fail('KEYRING_INVALID', `secret for kid ${kid} is not base64`);
    }
    if (bytes.byteLength < MIN_QUOTA_SNAPSHOT_SECRET_BYTES) {
      fail('KEYRING_INVALID', `secret for kid ${kid} must be at least ${MIN_QUOTA_SNAPSHOT_SECRET_BYTES} bytes`);
    }
    keys.set(kid, await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']));
  }
  if (!keys.has(activeKid)) fail('KEYRING_INVALID', `active kid ${activeKid} is not in QUOTA_SNAPSHOT_KEYS`);
  return { activeKid, keys };
}

// ---------------------------------------------------------------------------
// Snapshot parsing and canonical form
// ---------------------------------------------------------------------------

function isoMillis(value: string, field: string): number {
  const millis = Date.parse(value);
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== value) {
    fail('MALFORMED', `${field} must be a canonical ISO 8601 timestamp`);
  }
  return millis;
}

function parseKeyUsage(input: unknown): QuotaSnapshotKeyUsage {
  if (!isRecord(input) || !hasExactFields(input, KEY_USAGE_FIELDS)) {
    fail('MALFORMED', `key usage must have exactly: ${KEY_USAGE_FIELDS.join(', ')}`);
  }
  const { keyId, cap, used, remaining } = input;
  if (typeof keyId !== 'string' || !ID.test(keyId)) fail('MALFORMED', 'keyId is invalid');
  if (!Number.isSafeInteger(cap) || (cap as number) <= 0) {
    fail('MALFORMED', `cap for ${keyId} must be a positive integer`);
  }
  if (!Number.isSafeInteger(used) || (used as number) < 0 || (used as number) > (cap as number)) {
    fail('MALFORMED', `used for ${keyId} must be an integer between 0 and cap`);
  }
  if (!Number.isSafeInteger(remaining) || remaining !== (cap as number) - (used as number)) {
    fail('MALFORMED', `remaining for ${keyId} must equal cap - used`);
  }
  return { keyId, cap: cap as number, used: used as number, remaining: remaining as number };
}

function parseSnapshotFields(input: Record<string, unknown>): Omit<QuotaSnapshot, 'format' | 'sequence'> {
  const { tenantId, capturedAt, weekStart, resetsAt, keys } = input;
  if (typeof tenantId !== 'string' || !ID.test(tenantId)) fail('MALFORMED', 'tenantId is invalid');
  if (!Number.isSafeInteger(capturedAt) || (capturedAt as number) <= 0) {
    fail('MALFORMED', 'capturedAt must be unix seconds');
  }
  if (typeof weekStart !== 'string' || typeof resetsAt !== 'string') {
    fail('MALFORMED', 'weekStart and resetsAt must be ISO 8601 timestamps');
  }
  const weekStartMs = isoMillis(weekStart, 'weekStart');
  const resetsAtMs = isoMillis(resetsAt, 'resetsAt');
  if (resetsAtMs <= weekStartMs) fail('MALFORMED', 'resetsAt must be after weekStart');
  const capturedMs = (capturedAt as number) * 1000;
  if (capturedMs < weekStartMs || capturedMs >= resetsAtMs) {
    fail('WINDOW_OUT_OF_RANGE', 'capturedAt must fall inside the weekly quota window');
  }
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > MAX_QUOTA_SNAPSHOT_KEYS) {
    fail('MALFORMED', `keys must have 1..${MAX_QUOTA_SNAPSHOT_KEYS} entries`);
  }
  const parsedKeys = keys.map(parseKeyUsage);
  const seen = new Set<string>();
  for (const usage of parsedKeys) {
    if (seen.has(usage.keyId)) fail('DUPLICATE_KEY', `${usage.keyId} is listed twice`);
    seen.add(usage.keyId);
  }
  parsedKeys.sort((a, b) => (a.keyId < b.keyId ? -1 : a.keyId > b.keyId ? 1 : 0));
  return {
    tenantId,
    capturedAt: capturedAt as number,
    weekStart,
    resetsAt,
    keys: parsedKeys,
  };
}

/** Strictly validate caller input for a snapshot; unknown fields are refused. */
export function parseQuotaSnapshotInput(input: unknown): QuotaSnapshotInput {
  if (!isRecord(input) || !hasExactFields(input, INPUT_FIELDS)) {
    fail('MALFORMED', `snapshot must have exactly: ${INPUT_FIELDS.join(', ')}`);
  }
  return parseSnapshotFields(input);
}

/** Strictly validate a full snapshot, including its format and chain sequence. */
export function parseQuotaSnapshot(input: unknown): QuotaSnapshot {
  if (!isRecord(input) || !hasExactFields(input, SNAPSHOT_FIELDS)) {
    fail('MALFORMED', `snapshot must have exactly: ${SNAPSHOT_FIELDS.join(', ')}`);
  }
  if (input.format !== QUOTA_SNAPSHOT_FORMAT) fail('MALFORMED', `format must be ${QUOTA_SNAPSHOT_FORMAT}`);
  if (!Number.isSafeInteger(input.sequence) || (input.sequence as number) < 0) {
    fail('MALFORMED', 'sequence must be a non-negative integer');
  }
  const fields = parseSnapshotFields(input);
  return {
    format: QUOTA_SNAPSHOT_FORMAT,
    tenantId: fields.tenantId,
    sequence: input.sequence as number,
    capturedAt: fields.capturedAt,
    weekStart: fields.weekStart,
    resetsAt: fields.resetsAt,
    keys: fields.keys,
  };
}

/** Canonical JSON: fixed field order and keys sorted by `keyId`. */
export function canonicalQuotaSnapshot(snapshot: QuotaSnapshot): string {
  const parsed = parseQuotaSnapshot(snapshot);
  return JSON.stringify({
    format: parsed.format,
    tenantId: parsed.tenantId,
    sequence: parsed.sequence,
    capturedAt: parsed.capturedAt,
    weekStart: parsed.weekStart,
    resetsAt: parsed.resetsAt,
    keys: parsed.keys.map((usage) => ({
      keyId: usage.keyId,
      cap: usage.cap,
      used: usage.used,
      remaining: usage.remaining,
    })),
  });
}

/** SHA-256 over the digest context, previous digest and canonical snapshot. */
export async function digestQuotaSnapshot(snapshot: QuotaSnapshot, previousDigest: string): Promise<string> {
  if (typeof previousDigest !== 'string' || !HEX64.test(previousDigest)) {
    fail('MALFORMED', 'previousDigest must be 32 bytes of lowercase hex');
  }
  return sha256Hex(`${QUOTA_SNAPSHOT_DIGEST_CONTEXT}${previousDigest}\n${canonicalQuotaSnapshot(snapshot)}`);
}

/** Strictly validate one signed audit entry. */
export function parseQuotaSnapshotAuditEntry(input: unknown): QuotaSnapshotAuditEntry {
  if (!isRecord(input) || !hasExactFields(input, ENTRY_FIELDS)) {
    fail('MALFORMED', `audit entry must have exactly: ${ENTRY_FIELDS.join(', ')}`);
  }
  const snapshot = parseQuotaSnapshot(input.snapshot);
  if (typeof input.previousDigest !== 'string' || !HEX64.test(input.previousDigest)) {
    fail('MALFORMED', 'previousDigest must be 32 bytes of lowercase hex');
  }
  if (typeof input.digest !== 'string' || !HEX64.test(input.digest)) {
    fail('MALFORMED', 'digest must be 32 bytes of lowercase hex');
  }
  if (typeof input.kid !== 'string' || !KID.test(input.kid)) fail('MALFORMED', 'kid is invalid');
  if (typeof input.signature !== 'string' || !HEX64.test(input.signature)) {
    fail('MALFORMED', 'signature must be 32 bytes of lowercase hex');
  }
  return {
    snapshot,
    previousDigest: input.previousDigest,
    digest: input.digest,
    kid: input.kid,
    signature: input.signature,
  };
}

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

export interface QuotaSnapshotObserveOptions {
  metrics?: QuotaSnapshotMetrics;
  onEvent?: (event: QuotaSnapshotEvent) => void;
}

export function createQuotaSnapshotMetrics(): QuotaSnapshotMetrics {
  return { signed: 0, verified: 0, rejected: {} };
}

function rejectObserved(
  options: QuotaSnapshotObserveOptions,
  code: QuotaSnapshotErrorCode,
  tenantId?: string,
): void {
  if (options.metrics) options.metrics.rejected[code] = (options.metrics.rejected[code] ?? 0) + 1;
  options.onEvent?.({
    type: 'quota_snapshot.rejected',
    code,
    ...(tenantId !== undefined ? { tenantId } : {}),
  });
}

// ---------------------------------------------------------------------------
// Signing and appending
// ---------------------------------------------------------------------------

async function signDigest(ring: QuotaSnapshotKeyRing, digest: string): Promise<{ kid: string; signature: string }> {
  const key = ring?.keys.get(ring.activeKid);
  if (!key) fail('KEYRING_INVALID', 'active signing key is missing');
  const signature = await crypto.subtle.sign('HMAC', key, utf8(`${QUOTA_SNAPSHOT_SIGNING_CONTEXT}${digest}`));
  return { kid: ring.activeKid, signature: toHex(new Uint8Array(signature)) };
}

/**
 * Build, sign and chain the next snapshot. `previous` is the last audit entry
 * in the chain, or null for the genesis snapshot (sequence 0).
 */
export async function appendQuotaSnapshot(
  previous: QuotaSnapshotAuditEntry | null,
  input: QuotaSnapshotInput,
  ring: QuotaSnapshotKeyRing,
  options: QuotaSnapshotObserveOptions = {},
): Promise<QuotaSnapshotAuditEntry> {
  const observedTenant =
    isRecord(input) && typeof input.tenantId === 'string' ? input.tenantId.slice(0, 128) : undefined;
  try {
    const parsed = parseQuotaSnapshotInput(input);
    let sequence = 0;
    let previousDigest = QUOTA_SNAPSHOT_GENESIS_DIGEST;

    if (previous !== null) {
      const last = parseQuotaSnapshotAuditEntry(previous);
      if (last.snapshot.tenantId !== parsed.tenantId) {
        fail('TENANT_MISMATCH', 'snapshot tenant differs from the previous snapshot');
      }
      if (parsed.capturedAt < last.snapshot.capturedAt) {
        fail('TIME_ROLLBACK', 'capturedAt must not go backwards');
      }
      const expectedDigest = await digestQuotaSnapshot(last.snapshot, last.previousDigest);
      if (expectedDigest !== last.digest) {
        fail('DIGEST_MISMATCH', 'previous audit entry digest does not match its content');
      }
      sequence = last.snapshot.sequence + 1;
      previousDigest = last.digest;
    }

    const snapshot: QuotaSnapshot = {
      format: QUOTA_SNAPSHOT_FORMAT,
      tenantId: parsed.tenantId,
      sequence,
      capturedAt: parsed.capturedAt,
      weekStart: parsed.weekStart,
      resetsAt: parsed.resetsAt,
      keys: parsed.keys,
    };
    const digest = await digestQuotaSnapshot(snapshot, previousDigest);
    const { kid, signature } = await signDigest(ring, digest);
    const entry: QuotaSnapshotAuditEntry = { snapshot, previousDigest, digest, kid, signature };

    if (options.metrics) options.metrics.signed += 1;
    options.onEvent?.({
      type: 'quota_snapshot.signed',
      tenantId: snapshot.tenantId,
      sequence: snapshot.sequence,
      capturedAt: snapshot.capturedAt,
      kid,
      keys: snapshot.keys.length,
    });
    return entry;
  } catch (error) {
    const code = error instanceof QuotaSnapshotError ? error.code : 'MALFORMED';
    rejectObserved(options, code, observedTenant);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

export interface VerifyQuotaSnapshotOptions extends QuotaSnapshotObserveOptions {
  /** Continue verification after a stored chain head; defaults to the genesis digest. */
  anchor?: QuotaSnapshotChainAnchor;
  /** Refuse snapshots for any other tenant. */
  expectedTenantId?: string;
  /** Kids explicitly revoked, for example after a leak, even if still in the ring. */
  revokedKids?: ReadonlySet<string>;
}

interface NormalizedAnchor {
  digest: string;
  sequence: number;
  capturedAt?: number;
}

function normalizeAnchor(anchor: QuotaSnapshotChainAnchor | undefined): NormalizedAnchor {
  if (anchor === undefined) return { digest: QUOTA_SNAPSHOT_GENESIS_DIGEST, sequence: -1 };
  if (
    !isRecord(anchor) ||
    typeof anchor.digest !== 'string' ||
    !HEX64.test(anchor.digest) ||
    !Number.isSafeInteger(anchor.sequence) ||
    anchor.sequence < -1 ||
    (anchor.capturedAt !== undefined && (!Number.isSafeInteger(anchor.capturedAt) || anchor.capturedAt <= 0))
  ) {
    fail('MALFORMED', 'anchor is invalid');
  }
  return {
    digest: anchor.digest,
    sequence: anchor.sequence,
    ...(anchor.capturedAt !== undefined ? { capturedAt: anchor.capturedAt } : {}),
  };
}

function verificationFailure(
  index: number,
  code: QuotaSnapshotErrorCode,
  message: string,
  options: QuotaSnapshotObserveOptions,
  tenantId?: string,
): QuotaSnapshotVerification {
  rejectObserved(options, code, tenantId);
  return { ok: false, brokenAt: index, code, message };
}

/**
 * Verify sequence, chain links, digests, signatures and time order. Returns the
 * first failing entry so operators can pinpoint an edited, missing, reordered
 * or forged snapshot.
 */
export async function verifyQuotaSnapshotAuditTrail(
  entries: readonly unknown[],
  ring: QuotaSnapshotKeyRing,
  options: VerifyQuotaSnapshotOptions = {},
): Promise<QuotaSnapshotVerification> {
  const anchor = normalizeAnchor(options.anchor);
  let previousDigest = anchor.digest;
  let previousSequence = anchor.sequence;
  let previousCapturedAt = anchor.capturedAt;
  let tenantId = options.expectedTenantId;
  const retiringKids = new Set<string>();

  for (let index = 0; index < entries.length; index++) {
    let entry: QuotaSnapshotAuditEntry;
    try {
      entry = parseQuotaSnapshotAuditEntry(entries[index]);
    } catch (error) {
      const code = error instanceof QuotaSnapshotError ? error.code : 'MALFORMED';
      const message = error instanceof Error ? error.message : 'audit entry is invalid';
      return verificationFailure(index, code, message, options, tenantId);
    }

    if (entry.snapshot.sequence !== previousSequence + 1) {
      return verificationFailure(
        index,
        'SEQUENCE_GAP',
        `expected sequence ${previousSequence + 1}, found ${entry.snapshot.sequence}`,
        options,
        tenantId ?? entry.snapshot.tenantId,
      );
    }
    if (entry.previousDigest !== previousDigest) {
      return verificationFailure(
        index,
        'CHAIN_BROKEN',
        'previousDigest does not match the preceding snapshot',
        options,
        tenantId ?? entry.snapshot.tenantId,
      );
    }
    if (tenantId === undefined) {
      tenantId = entry.snapshot.tenantId;
    } else if (entry.snapshot.tenantId !== tenantId) {
      return verificationFailure(
        index,
        'TENANT_MISMATCH',
        'snapshot belongs to a different tenant',
        options,
        tenantId,
      );
    }
    if (previousCapturedAt !== undefined && entry.snapshot.capturedAt < previousCapturedAt) {
      return verificationFailure(
        index,
        'TIME_ROLLBACK',
        'capturedAt goes backwards in the chain',
        options,
        tenantId,
      );
    }

    const expectedDigest = await digestQuotaSnapshot(entry.snapshot, entry.previousDigest);
    if (expectedDigest !== entry.digest) {
      return verificationFailure(
        index,
        'DIGEST_MISMATCH',
        'snapshot content does not match the recorded digest',
        options,
        tenantId,
      );
    }
    if (options.revokedKids?.has(entry.kid)) {
      return verificationFailure(index, 'RETIRED_KID', `kid ${entry.kid} has been revoked`, options, tenantId);
    }
    const key = ring?.keys.get(entry.kid);
    if (!key) {
      return verificationFailure(index, 'UNKNOWN_KID', `kid ${entry.kid} is not in the key ring`, options, tenantId);
    }
    let valid = false;
    try {
      valid = await crypto.subtle.verify(
        'HMAC',
        key,
        fromHex(entry.signature),
        utf8(`${QUOTA_SNAPSHOT_SIGNING_CONTEXT}${entry.digest}`),
      );
    } catch {
      valid = false;
    }
    if (!valid) {
      return verificationFailure(index, 'BAD_SIGNATURE', 'snapshot signature does not verify', options, tenantId);
    }

    if (entry.kid !== ring.activeKid) retiringKids.add(entry.kid);
    previousDigest = entry.digest;
    previousSequence = entry.snapshot.sequence;
    previousCapturedAt = entry.snapshot.capturedAt;
  }

  const signedWithRetiringKey = [...retiringKids];
  if (options.metrics) options.metrics.verified += 1;
  options.onEvent?.({
    type: 'quota_snapshot.verified',
    tenantId: tenantId ?? '',
    entries: entries.length,
    headDigest: previousDigest,
    retiringKids: signedWithRetiringKey,
  });
  return { ok: true, entries: entries.length, headDigest: previousDigest, retiringKids: signedWithRetiringKey };
}

// ---------------------------------------------------------------------------
// Stateful trail
// ---------------------------------------------------------------------------

export interface QuotaSnapshotAuditTrailOptions extends QuotaSnapshotObserveOptions {
  ring: QuotaSnapshotKeyRing;
  /** The trail belongs to one tenant; snapshots for another tenant are refused. */
  tenantId: string;
  now?: () => Date;
  revokedKids?: ReadonlySet<string>;
}

export interface QuotaSnapshotAppendInput {
  capturedAt?: number;
  weekStart: string;
  resetsAt: string;
  keys: QuotaSnapshotKeyUsage[];
}

/**
 * Append-only signed snapshot trail for one tenant. Appends are serialized so
 * concurrent calls get consecutive sequence numbers, and a snapshot is kept
 * only after its signature succeeds.
 */
export class QuotaSnapshotAuditTrail {
  private readonly ring: QuotaSnapshotKeyRing;
  private readonly tenantId: string;
  private readonly now: () => Date;
  private readonly revokedKids?: ReadonlySet<string>;
  private readonly observe: QuotaSnapshotObserveOptions;
  private readonly log: QuotaSnapshotAuditEntry[] = [];
  private tail: Promise<unknown> = Promise.resolve();

  constructor(options: QuotaSnapshotAuditTrailOptions) {
    if (typeof options?.tenantId !== 'string' || !ID.test(options.tenantId)) {
      fail('MALFORMED', 'tenantId is invalid');
    }
    this.ring = options.ring;
    this.tenantId = options.tenantId;
    this.now = options.now ?? (() => new Date());
    this.revokedKids = options.revokedKids;
    this.observe = {
      ...(options.metrics ? { metrics: options.metrics } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    };
  }

  append(input: QuotaSnapshotAppendInput): Promise<QuotaSnapshotAuditEntry> {
    const run = this.tail.then(async () => {
      const capturedAt = input?.capturedAt ?? Math.floor(this.now().getTime() / 1000);
      const previous = this.log[this.log.length - 1] ?? null;
      const entry = await appendQuotaSnapshot(
        previous,
        {
          tenantId: this.tenantId,
          capturedAt,
          weekStart: input?.weekStart,
          resetsAt: input?.resetsAt,
          keys: input?.keys,
        } as QuotaSnapshotInput,
        this.ring,
        this.observe,
      );
      this.log.push(entry);
      return entry;
    });
    // Keep the chain usable after a failed append; the failure still reaches the caller.
    this.tail = run.catch(() => undefined);
    return run;
  }

  entries(): QuotaSnapshotAuditEntry[] {
    return this.log.map((entry) => ({
      ...entry,
      snapshot: { ...entry.snapshot, keys: entry.snapshot.keys.map((usage) => ({ ...usage })) },
    }));
  }

  headDigest(): string {
    return this.log[this.log.length - 1]?.digest ?? QUOTA_SNAPSHOT_GENESIS_DIGEST;
  }

  verify(revokedKids: ReadonlySet<string> | undefined = this.revokedKids): Promise<QuotaSnapshotVerification> {
    return verifyQuotaSnapshotAuditTrail(this.log, this.ring, {
      expectedTenantId: this.tenantId,
      ...(revokedKids ? { revokedKids } : {}),
      ...this.observe,
    });
  }
}

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------

function utf8(value: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(value);
}

async function sha256Hex(value: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(value))));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function base64Decode(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error('not base64');
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
