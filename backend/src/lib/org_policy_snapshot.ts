/**
 * Resumable org policy snapshots (#1756).
 *
 * An org policy snapshot freezes the policy documents for a set of subjects
 * (agents, merchants, workflows) at one point in time. Capturing a large org
 * can take several calls, so `OrgPolicySnapshotTracker` records one subject at
 * a time in a fixed order and persists a checkpoint behind
 * `OrgPolicySnapshotStore` (optimistic versions, like the KYC packet
 * repository). After a crash or lost response the caller resumes from
 * `nextSequence` instead of starting over.
 *
 * - `start` opens progress for the required subjects. Sending the same
 *   snapshot again with the same organization and subjects is a resume.
 * - `recordPolicy` records one numbered entry. Replays that match the stored
 *   entry return `duplicate: true`; skipped steps and conflicting replays are
 *   refused with the sequence to resume from.
 * - `checkpoint` / `resume` report collected and missing subjects.
 * - `complete` seals the snapshot with a deterministic SHA-256 digest over the
 *   canonical JSON of the ordered entries. It is safe to retry; an already
 *   completed snapshot is returned with `alreadyCompleted: true`.
 *
 * Policies are plain JSON documents `{ version, rules }` (version is a
 * positive integer, at most 64 rules with unique ids and a non-empty kind).
 * Canonical JSON sorts object keys and only allows integer numbers, matching
 * the Python mirror in `ml-service/app/org_policy_snapshot`. Every outcome
 * emits one `org_policy_snapshot.*` event; policy contents are never logged.
 */
import { createHash } from 'node:crypto';

export const ORG_POLICY_SNAPSHOT_SCHEMA_VERSION = 1 as const;
export const MAX_ORG_POLICY_SNAPSHOT_SUBJECTS = 500;
export const MAX_ORG_POLICY_RULES = 64;
export const MAX_ORG_POLICY_DOCUMENT_BYTES = 64 * 1024;
export const DEFAULT_ORG_POLICY_SNAPSHOT_RESUME_WINDOW_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_ORG_POLICY_SNAPSHOT_CONFLICT_RETRIES = 3;

export type OrgPolicySnapshotStatus = 'collecting' | 'complete' | 'abandoned';

export interface OrgPolicyRule {
  id: string;
  kind: string;
  [key: string]: unknown;
}

export interface OrgPolicyDocument {
  version: number;
  rules: readonly OrgPolicyRule[];
}

export interface OrgPolicySnapshotEntry {
  readonly sequence: number;
  readonly subjectId: string;
  readonly policyVersion: number;
  readonly policyDigest: string;
  readonly policy: OrgPolicyDocument;
  /** Unix seconds. */
  readonly recordedAt: number;
  readonly recordedBy: string;
}

export interface OrgPolicySnapshotProgress {
  snapshotId: string;
  organizationId: string;
  requiredSubjects: string[];
  /** Applied entries, `entries[i].sequence === i + 1`. */
  entries: OrgPolicySnapshotEntry[];
  status: OrgPolicySnapshotStatus;
  startedAt: number;
  updatedAt: number;
  /** After this the progress can no longer be resumed. */
  resumableUntil: number;
  version: number;
  completedAt?: number;
  snapshotDigest?: string;
}

export interface OrgPolicySnapshotCheckpoint {
  readonly snapshotId: string;
  readonly organizationId: string;
  readonly status: OrgPolicySnapshotStatus;
  /** Sequence number the next `recordPolicy` call must use. */
  readonly nextSequence: number;
  readonly total: number;
  readonly collected: readonly string[];
  readonly missing: readonly string[];
  readonly ready: boolean;
  readonly resumableUntil: number;
  readonly version: number;
  readonly snapshotDigest: string | null;
}

export interface OrgPolicySnapshot {
  readonly schemaVersion: typeof ORG_POLICY_SNAPSHOT_SCHEMA_VERSION;
  readonly snapshotId: string;
  readonly organizationId: string;
  readonly completedAt: number;
  readonly entries: readonly OrgPolicySnapshotEntry[];
  readonly digest: string;
}

export type OrgPolicySnapshotErrorCode =
  | 'INVALID_SNAPSHOT'
  | 'INVALID_ENTRY'
  | 'SNAPSHOT_EXISTS'
  | 'SNAPSHOT_NOT_FOUND'
  | 'SNAPSHOT_CLOSED'
  | 'SNAPSHOT_EXPIRED'
  | 'OUT_OF_ORDER'
  | 'SUBJECT_MISMATCH'
  | 'ENTRY_CONFLICT'
  | 'INCOMPLETE'
  | 'CONFLICT';

export class OrgPolicySnapshotError extends Error {
  readonly code: OrgPolicySnapshotErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: OrgPolicySnapshotErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'OrgPolicySnapshotError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

export type OrgPolicySnapshotPersistenceErrorCode = 'CONFLICT' | 'INVALID_SNAPSHOT';

export class OrgPolicySnapshotPersistenceError extends Error {
  readonly code: OrgPolicySnapshotPersistenceErrorCode;

  constructor(code: OrgPolicySnapshotPersistenceErrorCode, message: string) {
    super(message);
    this.name = 'OrgPolicySnapshotPersistenceError';
    this.code = code;
  }
}

export interface OrgPolicySnapshotStore {
  load(snapshotId: string): Promise<OrgPolicySnapshotProgress | null>;
  /** Save when the stored version equals `expectedVersion`; null means it must not exist yet. */
  save(progress: OrgPolicySnapshotProgress, expectedVersion: number | null): Promise<void>;
}

function cloneJson<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => cloneJson(item)) as unknown as T;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    result[key] = cloneJson(child);
  }
  return result as T;
}

function cloneProgress(progress: OrgPolicySnapshotProgress): OrgPolicySnapshotProgress {
  return {
    ...progress,
    requiredSubjects: [...progress.requiredSubjects],
    entries: progress.entries.map((entry) => ({
      ...entry,
      policy: cloneJson(entry.policy),
    })),
  };
}

/** In-memory store for tests and single-process deployments. */
export class InMemoryOrgPolicySnapshotStore implements OrgPolicySnapshotStore {
  private readonly records = new Map<string, OrgPolicySnapshotProgress>();

  async load(snapshotId: string): Promise<OrgPolicySnapshotProgress | null> {
    const record = this.records.get(snapshotId);
    return record ? cloneProgress(record) : null;
  }

  async save(progress: OrgPolicySnapshotProgress, expectedVersion: number | null): Promise<void> {
    const current = this.records.get(progress.snapshotId);
    if ((current ? current.version : null) !== expectedVersion) {
      throw new OrgPolicySnapshotPersistenceError(
        'CONFLICT',
        `snapshot ${progress.snapshotId} changed since version ${String(expectedVersion)}`,
      );
    }
    this.records.set(progress.snapshotId, cloneProgress(progress));
  }
}

export type OrgPolicySnapshotEventName =
  | 'org_policy_snapshot.started'
  | 'org_policy_snapshot.resumed'
  | 'org_policy_snapshot.entry_recorded'
  | 'org_policy_snapshot.entry_duplicate'
  | 'org_policy_snapshot.conflict_retried'
  | 'org_policy_snapshot.rejected'
  | 'org_policy_snapshot.completed'
  | 'org_policy_snapshot.abandoned';

export interface OrgPolicySnapshotEvent {
  readonly name: OrgPolicySnapshotEventName;
  readonly snapshotId?: string;
  readonly organizationId?: string;
  readonly subjectId?: string;
  readonly sequence?: number;
  readonly total?: number;
  readonly missing?: number;
  readonly entries?: number;
  readonly attempt?: number;
  readonly via?: string;
  readonly reason?: string;
}

export interface OrgPolicySnapshotEvents {
  emit(event: OrgPolicySnapshotEvent): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createOrgPolicySnapshotEvents(
  write: (line: string) => void = (line) => console.info(line),
): OrgPolicySnapshotEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const key = event.reason ? `${event.name}.${event.reason}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'org-policy-snapshot', event: name, ...fields }));
      } catch {
        // Observability must never break snapshot progress.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function invalidError(code: OrgPolicySnapshotErrorCode, message: string): OrgPolicySnapshotError {
  return new OrgPolicySnapshotError(code, message);
}

/** Deterministic JSON matching the Python mirror: sorted keys, integers only. */
export function canonicalJson(value: unknown, path = '$', depth = 0): string {
  if (depth > 16) throw invalidError('INVALID_ENTRY', `${path} exceeds the maximum nesting depth`);
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw invalidError('INVALID_ENTRY', `${path} must be an integer for canonical JSON`);
    }
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item, index) => canonicalJson(item, `${path}[${index}]`, depth + 1)).join(',')}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], `${path}.${key}`, depth + 1)}`);
    return `{${parts.join(',')}}`;
  }
  throw invalidError('INVALID_ENTRY', `${path} has an unsupported value`);
}

export interface ValidatedOrgPolicy {
  readonly policy: OrgPolicyDocument;
  readonly version: number;
  readonly digest: string;
}

/** Validate a policy document and return its canonical copy and SHA-256 digest. */
export function validateOrgPolicyDocument(input: unknown): ValidatedOrgPolicy {
  if (!isRecord(input)) throw invalidError('INVALID_ENTRY', 'policy must be an object');
  const { version, rules } = input;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw invalidError('INVALID_ENTRY', 'policy.version must be a positive integer');
  }
  if (!Array.isArray(rules) || rules.length > MAX_ORG_POLICY_RULES) {
    throw invalidError('INVALID_ENTRY', `policy.rules must be an array of at most ${MAX_ORG_POLICY_RULES} entries`);
  }
  const seen = new Set<string>();
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index];
    if (!isRecord(rule)) throw invalidError('INVALID_ENTRY', `policy.rules[${index}] must be an object`);
    if (typeof rule.id !== 'string' || !RULE_ID.test(rule.id)) {
      throw invalidError('INVALID_ENTRY', `policy.rules[${index}].id is invalid`);
    }
    if (seen.has(rule.id)) throw invalidError('INVALID_ENTRY', `rule id ${rule.id} is duplicated`);
    seen.add(rule.id);
    if (typeof rule.kind !== 'string' || rule.kind.trim().length === 0 || rule.kind.length > 64) {
      throw invalidError('INVALID_ENTRY', `policy.rules[${index}].kind is invalid`);
    }
  }
  const canonical = canonicalJson(input, 'policy');
  if (Buffer.byteLength(canonical, 'utf8') > MAX_ORG_POLICY_DOCUMENT_BYTES) {
    throw invalidError('INVALID_ENTRY', `policy exceeds ${MAX_ORG_POLICY_DOCUMENT_BYTES} bytes`);
  }
  const digest = createHash('sha256').update(canonical, 'utf8').digest('hex');
  const policy = JSON.parse(canonical) as OrgPolicyDocument;
  return { policy, version, digest };
}

export interface OrgPolicySnapshotDigestInput {
  readonly snapshotId: string;
  readonly organizationId: string;
  readonly entries: readonly Pick<OrgPolicySnapshotEntry, 'subjectId' | 'policyVersion' | 'policyDigest' | 'policy'>[];
}

/** SHA-256 over the canonical snapshot content; timestamps and actors are excluded. */
export function computeOrgPolicySnapshotDigest(input: OrgPolicySnapshotDigestInput): string {
  const canonical = canonicalJson({
    schemaVersion: ORG_POLICY_SNAPSHOT_SCHEMA_VERSION,
    snapshotId: input.snapshotId,
    organizationId: input.organizationId,
    entries: input.entries.map((entry) => ({
      subjectId: entry.subjectId,
      policyVersion: entry.policyVersion,
      policyDigest: entry.policyDigest,
      policy: entry.policy,
    })),
  }, 'snapshot');
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export interface StartOrgPolicySnapshotInput {
  snapshotId: string;
  organizationId: string;
  requiredSubjects: string[];
}

export interface RecordOrgPolicyInput {
  sequence: number;
  subjectId: string;
  policy: OrgPolicyDocument;
  recordedBy: string;
}

export interface OrgPolicySnapshotEntryResult {
  readonly checkpoint: OrgPolicySnapshotCheckpoint;
  readonly duplicate: boolean;
}

export interface OrgPolicySnapshotCompletion {
  readonly checkpoint: OrgPolicySnapshotCheckpoint;
  readonly snapshot: OrgPolicySnapshot;
  /** True when this call found the work already done. */
  readonly alreadyCompleted: boolean;
}

export interface OrgPolicySnapshotVerification {
  readonly valid: boolean;
  readonly reasons: readonly string[];
  readonly entries: number;
}

export interface OrgPolicySnapshotTrackerOptions {
  now?: () => number;
  events?: OrgPolicySnapshotEvents;
  resumeWindowSeconds?: number;
  maxConflictRetries?: number;
}

function validateStartInput(input: unknown): StartOrgPolicySnapshotInput {
  if (!isRecord(input)) throw invalidError('INVALID_SNAPSHOT', 'snapshot input must be an object');
  const { snapshotId, organizationId, requiredSubjects } = input;
  if (typeof snapshotId !== 'string' || !ID.test(snapshotId)) throw invalidError('INVALID_SNAPSHOT', 'snapshotId is invalid');
  if (typeof organizationId !== 'string' || !ID.test(organizationId)) {
    throw invalidError('INVALID_SNAPSHOT', 'organizationId is invalid');
  }
  if (!Array.isArray(requiredSubjects) || requiredSubjects.length === 0 || requiredSubjects.length > MAX_ORG_POLICY_SNAPSHOT_SUBJECTS) {
    throw invalidError('INVALID_SNAPSHOT', `requiredSubjects must contain 1-${MAX_ORG_POLICY_SNAPSHOT_SUBJECTS} subject ids`);
  }
  const subjects: string[] = [];
  for (const subject of requiredSubjects) {
    if (typeof subject !== 'string' || !ID.test(subject)) {
      throw invalidError('INVALID_SNAPSHOT', 'requiredSubjects contains an invalid subject id');
    }
    if (subjects.includes(subject)) throw invalidError('INVALID_SNAPSHOT', `subject ${subject} is listed twice`);
    subjects.push(subject);
  }
  return { snapshotId, organizationId, requiredSubjects: subjects };
}

function validateRecordInput(input: unknown): RecordOrgPolicyInput & { policyDigest: string } {
  if (!isRecord(input)) throw invalidError('INVALID_ENTRY', 'entry input must be an object');
  const { sequence, subjectId, recordedBy } = input;
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1 || sequence > MAX_ORG_POLICY_SNAPSHOT_SUBJECTS) {
    throw invalidError('INVALID_ENTRY', `sequence must be an integer between 1 and ${MAX_ORG_POLICY_SNAPSHOT_SUBJECTS}`);
  }
  if (typeof subjectId !== 'string' || !ID.test(subjectId)) throw invalidError('INVALID_ENTRY', 'subjectId is invalid');
  if (typeof recordedBy !== 'string' || !ID.test(recordedBy)) throw invalidError('INVALID_ENTRY', 'recordedBy is invalid');
  const validated = validateOrgPolicyDocument(input.policy);
  return {
    sequence,
    subjectId,
    policy: validated.policy,
    recordedBy,
    policyDigest: validated.digest,
  };
}

function sameIdentity(progress: OrgPolicySnapshotProgress, input: StartOrgPolicySnapshotInput): boolean {
  return (
    progress.organizationId === input.organizationId &&
    progress.requiredSubjects.length === input.requiredSubjects.length &&
    progress.requiredSubjects.every((subject, index) => subject === input.requiredSubjects[index])
  );
}

function checkpointFor(progress: OrgPolicySnapshotProgress): OrgPolicySnapshotCheckpoint {
  const collected = progress.entries.map((entry) => entry.subjectId);
  const missing = progress.requiredSubjects.filter((subject) => !collected.includes(subject));
  return Object.freeze({
    snapshotId: progress.snapshotId,
    organizationId: progress.organizationId,
    status: progress.status,
    nextSequence: progress.entries.length + 1,
    total: progress.requiredSubjects.length,
    collected: Object.freeze(collected),
    missing: Object.freeze(missing),
    ready: missing.length === 0,
    resumableUntil: progress.resumableUntil,
    version: progress.version,
    snapshotDigest: progress.snapshotDigest ?? null,
  });
}

function snapshotFor(progress: OrgPolicySnapshotProgress): OrgPolicySnapshot {
  const entries = Object.freeze(progress.entries.map((entry) => Object.freeze({
    ...entry,
    policy: cloneJson(entry.policy),
  })));
  const digest = progress.snapshotDigest ?? computeOrgPolicySnapshotDigest({
    snapshotId: progress.snapshotId,
    organizationId: progress.organizationId,
    entries,
  });
  return Object.freeze({
    schemaVersion: ORG_POLICY_SNAPSHOT_SCHEMA_VERSION,
    snapshotId: progress.snapshotId,
    organizationId: progress.organizationId,
    completedAt: progress.completedAt ?? progress.updatedAt,
    entries,
    digest,
  });
}

/** Verify snapshot shape, sequence, per-policy digests and the snapshot digest. */
export function verifyOrgPolicySnapshot(snapshot: OrgPolicySnapshot): OrgPolicySnapshotVerification {
  const reasons: string[] = [];
  if (!isRecord(snapshot)) return Object.freeze({ valid: false, reasons: Object.freeze(['shape']), entries: 0 });
  if (snapshot.schemaVersion !== ORG_POLICY_SNAPSHOT_SCHEMA_VERSION) reasons.push('schema_version');
  if (typeof snapshot.snapshotId !== 'string' || !ID.test(snapshot.snapshotId)) reasons.push('snapshot_id');
  if (typeof snapshot.organizationId !== 'string' || !ID.test(snapshot.organizationId)) reasons.push('organization_id');
  if (!Array.isArray(snapshot.entries)) {
    reasons.push('entries_shape');
    return Object.freeze({ valid: false, reasons: Object.freeze(reasons), entries: 0 });
  }
  if (typeof snapshot.digest !== 'string' || !HEX64.test(snapshot.digest)) reasons.push('digest_format');
  const subjects = new Set<string>();
  snapshot.entries.forEach((entry, index) => {
    if (!isRecord(entry)) {
      reasons.push(`entry_shape:${index + 1}`);
      return;
    }
    if (entry.sequence !== index + 1) reasons.push(`sequence:${entry.sequence}`);
    if (typeof entry.subjectId !== 'string' || !ID.test(entry.subjectId)) {
      reasons.push(`subject:${index + 1}`);
    } else if (subjects.has(entry.subjectId)) {
      reasons.push(`subject_duplicate:${entry.subjectId}`);
    } else {
      subjects.add(entry.subjectId);
    }
    try {
      const validated = validateOrgPolicyDocument(entry.policy);
      if (entry.policyVersion !== validated.version) reasons.push(`policy_version:${index + 1}`);
      if (entry.policyDigest !== validated.digest) reasons.push(`policy_digest:${index + 1}`);
    } catch {
      reasons.push(`policy:${index + 1}`);
    }
  });
  if (reasons.length === 0) {
    try {
      if (computeOrgPolicySnapshotDigest(snapshot) !== snapshot.digest) reasons.push('snapshot_digest');
    } catch {
      reasons.push('snapshot_digest');
    }
  }
  const frozenReasons = Object.freeze(reasons);
  return Object.freeze({ valid: frozenReasons.length === 0, reasons: frozenReasons, entries: snapshot.entries.length });
}

export class OrgPolicySnapshotTracker {
  private readonly store: OrgPolicySnapshotStore;
  private readonly now: () => number;
  private readonly events: OrgPolicySnapshotEvents;
  private readonly resumeWindowSeconds: number;
  private readonly maxConflictRetries: number;

  constructor(store: OrgPolicySnapshotStore = new InMemoryOrgPolicySnapshotStore(), options: OrgPolicySnapshotTrackerOptions = {}) {
    this.store = store;
    this.now = options.now ?? Date.now;
    this.events = options.events ?? createOrgPolicySnapshotEvents();
    this.resumeWindowSeconds = options.resumeWindowSeconds ?? DEFAULT_ORG_POLICY_SNAPSHOT_RESUME_WINDOW_SECONDS;
    this.maxConflictRetries = options.maxConflictRetries ?? DEFAULT_ORG_POLICY_SNAPSHOT_CONFLICT_RETRIES;
    if (!Number.isSafeInteger(this.resumeWindowSeconds) || this.resumeWindowSeconds <= 0) {
      throw new OrgPolicySnapshotError('INVALID_SNAPSHOT', 'resumeWindowSeconds must be a positive integer');
    }
    if (!Number.isSafeInteger(this.maxConflictRetries) || this.maxConflictRetries < 0) {
      throw new OrgPolicySnapshotError('INVALID_SNAPSHOT', 'maxConflictRetries must be a non-negative integer');
    }
  }

  private nowSeconds(): number {
    return Math.floor(this.now() / 1000);
  }

  /** Open progress, or resume the existing record when the identity matches. */
  async start(input: unknown): Promise<OrgPolicySnapshotCheckpoint> {
    let validated: StartOrgPolicySnapshotInput;
    try {
      validated = validateStartInput(input);
    } catch (error) {
      const candidate = isRecord(input) ? input.snapshotId : undefined;
      this.emitRejected(candidate, error instanceof OrgPolicySnapshotError ? error.code : 'INVALID_SNAPSHOT');
      throw error;
    }
    const nowSeconds = this.nowSeconds();
    const existing = await this.store.load(validated.snapshotId);
    if (existing) {
      if (!sameIdentity(existing, validated)) {
        throw this.fail(validated.snapshotId, 'SNAPSHOT_EXISTS', `snapshot ${validated.snapshotId} exists with different details`);
      }
      this.emit({ name: 'org_policy_snapshot.resumed', snapshotId: existing.snapshotId, organizationId: existing.organizationId, via: 'start' });
      return checkpointFor(await this.expireIfDue(existing, nowSeconds));
    }
    const progress: OrgPolicySnapshotProgress = {
      ...validated,
      entries: [],
      status: 'collecting',
      startedAt: nowSeconds,
      updatedAt: nowSeconds,
      resumableUntil: nowSeconds + this.resumeWindowSeconds,
      version: 1,
    };
    try {
      await this.store.save(progress, null);
    } catch (error) {
      if (error instanceof OrgPolicySnapshotPersistenceError && error.code === 'CONFLICT') {
        // A concurrent start won the race; treat it like a second start call.
        return this.start(input);
      }
      throw error;
    }
    this.emit({
      name: 'org_policy_snapshot.started',
      snapshotId: progress.snapshotId,
      organizationId: progress.organizationId,
      total: progress.requiredSubjects.length,
    });
    return checkpointFor(progress);
  }

  /** Current checkpoint, or null when no progress exists. */
  async checkpoint(snapshotId: string): Promise<OrgPolicySnapshotCheckpoint | null> {
    if (typeof snapshotId !== 'string' || !ID.test(snapshotId)) {
      throw this.fail(typeof snapshotId === 'string' ? snapshotId : '', 'INVALID_SNAPSHOT', 'snapshotId is invalid');
    }
    const progress = await this.store.load(snapshotId);
    return progress ? checkpointFor(await this.expireIfDue(progress, this.nowSeconds())) : null;
  }

  /** Same as `checkpoint`, but a missing record is an error and the resume is logged. */
  async resume(snapshotId: string): Promise<OrgPolicySnapshotCheckpoint> {
    const checkpoint = await this.checkpoint(snapshotId);
    if (!checkpoint) throw this.fail(snapshotId, 'SNAPSHOT_NOT_FOUND', `snapshot ${snapshotId} was not found`);
    this.emit({
      name: 'org_policy_snapshot.resumed',
      snapshotId,
      organizationId: checkpoint.organizationId,
      via: 'resume',
      sequence: checkpoint.nextSequence,
    });
    return checkpoint;
  }

  async recordPolicy(snapshotId: string, input: unknown): Promise<OrgPolicySnapshotEntryResult> {
    if (typeof snapshotId !== 'string' || !ID.test(snapshotId)) {
      throw this.fail(typeof snapshotId === 'string' ? snapshotId : '', 'INVALID_SNAPSHOT', 'snapshotId is invalid');
    }
    let entry: RecordOrgPolicyInput & { policyDigest: string };
    try {
      entry = validateRecordInput(input);
    } catch (error) {
      this.emitRejected(snapshotId, error instanceof OrgPolicySnapshotError ? error.code : 'INVALID_ENTRY');
      throw error;
    }

    return this.withRetry(snapshotId, async () => {
      const nowSeconds = this.nowSeconds();
      const loaded = await this.store.load(snapshotId);
      if (!loaded) throw this.fail(snapshotId, 'SNAPSHOT_NOT_FOUND', `snapshot ${snapshotId} was not found`);

      // Replays are answered even after the snapshot closed, so a retried entry never fails.
      const stored = loaded.entries[entry.sequence - 1];
      if (stored) {
        if (stored.subjectId === entry.subjectId && stored.policyDigest === entry.policyDigest && stored.recordedBy === entry.recordedBy) {
          this.emit({
            name: 'org_policy_snapshot.entry_duplicate',
            snapshotId,
            sequence: entry.sequence,
            subjectId: entry.subjectId,
          });
          return { checkpoint: checkpointFor(loaded), duplicate: true };
        }
        throw this.fail(snapshotId, 'ENTRY_CONFLICT', `entry ${entry.sequence} was already recorded with different content`, {
          sequence: entry.sequence,
          nextSequence: loaded.entries.length + 1,
        });
      }

      const progress = await this.expireIfDue(loaded, nowSeconds);
      if (progress.status === 'abandoned') {
        throw this.fail(snapshotId, 'SNAPSHOT_EXPIRED', `snapshot ${snapshotId} can no longer be resumed`);
      }
      if (progress.status !== 'collecting') {
        throw this.fail(snapshotId, 'SNAPSHOT_CLOSED', `snapshot ${snapshotId} is ${progress.status}`);
      }
      const nextSequence = progress.entries.length + 1;
      if (entry.sequence !== nextSequence) {
        throw this.fail(snapshotId, 'OUT_OF_ORDER', `expected entry ${nextSequence}, got ${entry.sequence}`, { nextSequence });
      }
      const expectedSubject = progress.requiredSubjects[entry.sequence - 1];
      if (entry.subjectId !== expectedSubject) {
        throw this.fail(snapshotId, 'SUBJECT_MISMATCH', `entry ${entry.sequence} must be for subject ${expectedSubject}`, {
          expectedSubject,
          nextSequence,
        });
      }

      const updated: OrgPolicySnapshotProgress = {
        ...progress,
        entries: [
          ...progress.entries,
          {
            sequence: entry.sequence,
            subjectId: entry.subjectId,
            policyVersion: entry.policy.version,
            policyDigest: entry.policyDigest,
            policy: entry.policy,
            recordedAt: nowSeconds,
            recordedBy: entry.recordedBy,
          },
        ],
        updatedAt: nowSeconds,
        version: progress.version + 1,
      };
      await this.store.save(updated, progress.version);
      const checkpoint = checkpointFor(updated);
      this.emit({
        name: 'org_policy_snapshot.entry_recorded',
        snapshotId,
        sequence: entry.sequence,
        subjectId: entry.subjectId,
        missing: checkpoint.missing.length,
      });
      return { checkpoint, duplicate: false };
    });
  }

  /** Seal the snapshot once every required subject is present. Safe to call again. */
  async complete(snapshotId: string): Promise<OrgPolicySnapshotCompletion> {
    if (typeof snapshotId !== 'string' || !ID.test(snapshotId)) {
      throw this.fail(typeof snapshotId === 'string' ? snapshotId : '', 'INVALID_SNAPSHOT', 'snapshotId is invalid');
    }

    return this.withRetry(snapshotId, async () => {
      const nowSeconds = this.nowSeconds();
      const loaded = await this.store.load(snapshotId);
      if (!loaded) throw this.fail(snapshotId, 'SNAPSHOT_NOT_FOUND', `snapshot ${snapshotId} was not found`);
      if (loaded.status === 'complete') {
        return {
          checkpoint: checkpointFor(loaded),
          snapshot: snapshotFor(loaded),
          alreadyCompleted: true,
        };
      }
      const progress = await this.expireIfDue(loaded, nowSeconds);
      if (progress.status === 'abandoned') {
        throw this.fail(snapshotId, 'SNAPSHOT_EXPIRED', `snapshot ${snapshotId} can no longer be resumed`);
      }
      const checkpoint = checkpointFor(progress);
      if (!checkpoint.ready) {
        throw this.fail(snapshotId, 'INCOMPLETE', `missing ${checkpoint.missing.join(', ')}`, {
          missing: [...checkpoint.missing],
          nextSequence: checkpoint.nextSequence,
        });
      }

      const digest = computeOrgPolicySnapshotDigest({
        snapshotId: progress.snapshotId,
        organizationId: progress.organizationId,
        entries: progress.entries,
      });
      const closed: OrgPolicySnapshotProgress = {
        ...progress,
        status: 'complete',
        updatedAt: nowSeconds,
        completedAt: nowSeconds,
        snapshotDigest: digest,
        version: progress.version + 1,
      };
      await this.store.save(closed, progress.version);
      const snapshot = snapshotFor(closed);
      this.emit({
        name: 'org_policy_snapshot.completed',
        snapshotId,
        organizationId: closed.organizationId,
        entries: closed.entries.length,
        total: closed.requiredSubjects.length,
      });
      return {
        checkpoint: checkpointFor(closed),
        snapshot,
        alreadyCompleted: false,
      };
    });
  }

  private async expireIfDue(progress: OrgPolicySnapshotProgress, nowSeconds: number): Promise<OrgPolicySnapshotProgress> {
    if (progress.status !== 'collecting' || nowSeconds <= progress.resumableUntil) return progress;
    const abandoned: OrgPolicySnapshotProgress = {
      ...progress,
      status: 'abandoned',
      updatedAt: nowSeconds,
      version: progress.version + 1,
    };
    try {
      await this.store.save(abandoned, progress.version);
    } catch (error) {
      if (error instanceof OrgPolicySnapshotPersistenceError && error.code === 'CONFLICT') {
        const latest = await this.store.load(progress.snapshotId);
        return latest ?? abandoned;
      }
      throw error;
    }
    this.emit({
      name: 'org_policy_snapshot.abandoned',
      snapshotId: progress.snapshotId,
      entries: progress.entries.length,
      total: progress.requiredSubjects.length,
    });
    return abandoned;
  }

  private async withRetry<T>(snapshotId: string, operation: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        const conflict = error instanceof OrgPolicySnapshotPersistenceError && error.code === 'CONFLICT';
        if (!conflict) throw error;
        if (attempt >= this.maxConflictRetries) {
          throw this.fail(snapshotId, 'CONFLICT', `snapshot ${snapshotId} kept changing; retry later`);
        }
        this.emit({ name: 'org_policy_snapshot.conflict_retried', snapshotId, attempt: attempt + 1 });
      }
    }
  }

  private emitRejected(snapshotId: unknown, code: string): void {
    this.emit({
      name: 'org_policy_snapshot.rejected',
      snapshotId: typeof snapshotId === 'string' && ID.test(snapshotId) ? snapshotId : undefined,
      reason: code.toLowerCase(),
    });
  }

  private fail(
    snapshotId: string,
    code: OrgPolicySnapshotErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ): OrgPolicySnapshotError {
    this.emitRejected(snapshotId, code);
    return new OrgPolicySnapshotError(code, message, details);
  }

  private emit(event: OrgPolicySnapshotEvent): void {
    try {
      this.events.emit(event);
    } catch {
      // Observability must never break snapshot progress.
    }
  }
}
