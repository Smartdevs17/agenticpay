/**
 * Backend coordinator and signed checkpoint persistence for resumable
 * organization policy snapshots (#1756).
 *
 * Mirrors `ml-service/app/org_policy_snapshot` with canonical SHA-256 rule
 * digests, optimistic cursor concurrency, HMAC-SHA256 signed checkpoint tokens
 * for cross-worker resume, and structured JSON observability. Uses only Node
 * built-ins (`node:crypto`).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export type PolicyEffect = 'allow' | 'deny' | 'review';
export type SnapshotJobStatus =
  | 'in_progress'
  | 'paused'
  | 'completed'
  | 'failed';

export interface OrgPolicyRule {
  ruleId: string;
  category: string;
  effect: PolicyEffect;
  version: number;
  limitMinor?: number | null;
  currency?: string | null;
  jurisdictions?: readonly string[];
}

export interface SnapshotCheckpointRecord {
  jobId: string;
  orgId: string;
  policyVersion: number;
  cursor: number;
  totalCount: number;
  runningDigest: string;
  status: SnapshotJobStatus;
  updatedAt: number;
  lastError: string | null;
}

export interface CompletedOrgPolicySnapshot {
  snapshotId: string;
  jobId: string;
  orgId: string;
  policyVersion: number;
  ruleCount: number;
  digest: string;
  completedAt: number;
}

export type PolicySnapshotErrorCode =
  | 'INVALID_INPUT'
  | 'DUPLICATE_RULE'
  | 'JOB_NOT_FOUND'
  | 'CURSOR_CONFLICT'
  | 'INVALID_TRANSITION'
  | 'INVALID_TOKEN'
  | 'SNAPSHOT_INCOMPLETE';

export class OrgPolicySnapshotError extends Error {
  readonly code: PolicySnapshotErrorCode;

  constructor(code: PolicySnapshotErrorCode, message: string) {
    super(message);
    this.name = 'OrgPolicySnapshotError';
    this.code = code;
  }
}

export interface OrgPolicySnapshotTelemetry {
  emit(event: string, fields: Record<string, unknown>): void;
  snapshot(): Readonly<Record<string, number>>;
}

const VALID_EFFECTS = new Set<PolicyEffect>(['allow', 'deny', 'review']);

export function createOrgPolicySnapshotTelemetry(
  write: (line: string) => void = (line) => console.info(line),
): OrgPolicySnapshotTelemetry {
  const counters = new Map<string, number>();
  return {
    emit(event, fields) {
      counters.set(event, (counters.get(event) ?? 0) + 1);
      try {
        write(
          JSON.stringify({
            service: 'org-policy-snapshot',
            event,
            ...fields,
          }),
        );
      } catch {
        // Telemetry must never interrupt snapshot progress.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function validateRule(rule: OrgPolicyRule): void {
  if (!rule.ruleId || rule.ruleId.length > 128) {
    throw new OrgPolicySnapshotError(
      'INVALID_INPUT',
      'ruleId must be 1..128 characters',
    );
  }
  if (!rule.category || rule.category.length > 64) {
    throw new OrgPolicySnapshotError(
      'INVALID_INPUT',
      'category must be 1..64 characters',
    );
  }
  if (!VALID_EFFECTS.has(rule.effect)) {
    throw new OrgPolicySnapshotError(
      'INVALID_INPUT',
      `unsupported policy effect: ${String(rule.effect)}`,
    );
  }
  if (!Number.isInteger(rule.version) || rule.version < 1) {
    throw new OrgPolicySnapshotError(
      'INVALID_INPUT',
      'rule version must be a positive integer',
    );
  }
  if (
    rule.limitMinor !== undefined &&
    rule.limitMinor !== null &&
    (!Number.isInteger(rule.limitMinor) || rule.limitMinor < 0)
  ) {
    throw new OrgPolicySnapshotError(
      'INVALID_INPUT',
      'limitMinor must be a non-negative integer',
    );
  }
}

/**
 * Canonical SHA-256 digest matching `ml-service/app/org_policy_snapshot`'s
 * `canonical_rule_digest` layout (`sort_keys=True`, compact JSON separators).
 */
export function computeCanonicalRuleDigest(rule: OrgPolicyRule): string {
  validateRule(rule);
  const canonical = {
    category: rule.category,
    currency: rule.currency ? rule.currency.toUpperCase() : null,
    effect: rule.effect,
    jurisdictions: [...(rule.jurisdictions ?? [])]
      .map((j) => j.toUpperCase())
      .sort(),
    limit_minor: rule.limitMinor ?? null,
    rule_id: rule.ruleId,
    version: rule.version,
  };
  return sha256Hex(JSON.stringify(canonical));
}

function advanceDigest(
  previousDigest: string,
  batchDigests: readonly string[],
): string {
  const hash = createHash('sha256');
  hash.update(previousDigest, 'utf8');
  for (const digest of batchDigests) {
    hash.update(':');
    hash.update(digest, 'utf8');
  }
  return hash.digest('hex');
}

/**
 * Serializes a checkpoint into an HMAC-SHA256 signed opaque resume token so
 * workers cannot forge or rewind cursors across restarts.
 */
export function serializeCheckpointToken(
  checkpoint: SnapshotCheckpointRecord,
  secret: string,
): string {
  if (!secret || secret.length < 16) {
    throw new OrgPolicySnapshotError(
      'INVALID_INPUT',
      'checkpoint signing secret must be at least 16 characters',
    );
  }
  const payload = Buffer.from(JSON.stringify(checkpoint), 'utf8').toString(
    'base64url',
  );
  const sig = createHmac('sha256', secret)
    .update(payload, 'utf8')
    .digest('base64url');
  return `${payload}.${sig}`;
}

export function deserializeCheckpointToken(
  token: string,
  secret: string,
): SnapshotCheckpointRecord {
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new OrgPolicySnapshotError(
      'INVALID_TOKEN',
      'checkpoint token format is invalid',
    );
  }
  const [payload, suppliedSig] = parts;
  const expectedSig = createHmac('sha256', secret)
    .update(payload, 'utf8')
    .digest('base64url');

  const a = Buffer.from(suppliedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new OrgPolicySnapshotError(
      'INVALID_TOKEN',
      'checkpoint token signature verification failed',
    );
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as SnapshotCheckpointRecord;
    if (
      typeof parsed.jobId !== 'string' ||
      typeof parsed.orgId !== 'string' ||
      !Number.isInteger(parsed.cursor) ||
      !Number.isInteger(parsed.totalCount) ||
      parsed.cursor < 0 ||
      parsed.cursor > parsed.totalCount
    ) {
      throw new Error('invalid fields');
    }
    return parsed;
  } catch {
    throw new OrgPolicySnapshotError(
      'INVALID_TOKEN',
      'checkpoint token payload is malformed',
    );
  }
}

interface InternalJob {
  rules: readonly OrgPolicyRule[];
  batchSize: number;
  checkpoint: SnapshotCheckpointRecord;
}

export class OrgPolicySnapshotCoordinator {
  private readonly jobs = new Map<string, InternalJob>();
  private readonly now: () => number;
  private readonly telemetry: OrgPolicySnapshotTelemetry;

  constructor(
    options: {
      now?: () => number;
      telemetry?: OrgPolicySnapshotTelemetry;
    } = {},
  ) {
    this.now = options.now ?? (() => Date.now());
    this.telemetry =
      options.telemetry ?? createOrgPolicySnapshotTelemetry();
  }

  startJob(params: {
    jobId: string;
    orgId: string;
    policyVersion: number;
    rules: readonly OrgPolicyRule[];
    batchSize?: number;
  }): SnapshotCheckpointRecord {
    const { jobId, orgId, policyVersion } = params;
    const batchSize = params.batchSize ?? 50;
    if (!jobId || !orgId) {
      throw new OrgPolicySnapshotError(
        'INVALID_INPUT',
        'jobId and orgId are required',
      );
    }
    if (!Number.isInteger(policyVersion) || policyVersion < 1) {
      throw new OrgPolicySnapshotError(
        'INVALID_INPUT',
        'policyVersion must be a positive integer',
      );
    }
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new OrgPolicySnapshotError(
        'INVALID_INPUT',
        'batchSize must be a positive integer',
      );
    }

    const existing = this.jobs.get(jobId);
    if (existing) {
      if (
        existing.checkpoint.orgId !== orgId ||
        existing.checkpoint.policyVersion !== policyVersion
      ) {
        throw new OrgPolicySnapshotError(
          'INVALID_INPUT',
          `job ${jobId} already exists for a different org or policy version`,
        );
      }
      return { ...existing.checkpoint };
    }

    const sortedRules = [...params.rules].sort((a, b) =>
      a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0,
    );
    const seen = new Set<string>();
    for (const rule of sortedRules) {
      validateRule(rule);
      if (seen.has(rule.ruleId)) {
        throw new OrgPolicySnapshotError(
          'DUPLICATE_RULE',
          `duplicate ruleId: ${rule.ruleId}`,
        );
      }
      seen.add(rule.ruleId);
    }

    const initialDigest = sha256Hex(`${orgId}:${policyVersion}`);
    const checkpoint: SnapshotCheckpointRecord = {
      jobId,
      orgId,
      policyVersion,
      cursor: 0,
      totalCount: sortedRules.length,
      runningDigest: initialDigest,
      status: sortedRules.length === 0 ? 'completed' : 'in_progress',
      updatedAt: this.now(),
      lastError: null,
    };

    this.jobs.set(jobId, { rules: sortedRules, batchSize, checkpoint });
    this.telemetry.emit('org_policy_snapshot.started', {
      jobId,
      orgId,
      policyVersion,
      totalCount: sortedRules.length,
    });
    return { ...checkpoint };
  }

  getCheckpoint(jobId: string): SnapshotCheckpointRecord | null {
    const job = this.jobs.get(jobId);
    return job ? { ...job.checkpoint } : null;
  }

  pauseJob(jobId: string): SnapshotCheckpointRecord {
    const job = this.requireJob(jobId);
    if (job.checkpoint.status === 'completed') {
      return { ...job.checkpoint };
    }
    job.checkpoint = {
      ...job.checkpoint,
      status: 'paused',
      updatedAt: this.now(),
    };
    this.telemetry.emit('org_policy_snapshot.paused', {
      jobId,
      cursor: job.checkpoint.cursor,
    });
    return { ...job.checkpoint };
  }

  resumeFromCheckpoint(
    checkpoint: SnapshotCheckpointRecord,
    rules: readonly OrgPolicyRule[],
    batchSize = 50,
  ): SnapshotCheckpointRecord {
    const sortedRules = [...rules].sort((a, b) =>
      a.ruleId < b.ruleId ? -1 : a.ruleId > b.ruleId ? 1 : 0,
    );
    if (sortedRules.length !== checkpoint.totalCount) {
      throw new OrgPolicySnapshotError(
        'INVALID_INPUT',
        `checkpoint totalCount ${checkpoint.totalCount} does not match catalog size ${sortedRules.length}`,
      );
    }
    const resumed: SnapshotCheckpointRecord = {
      ...checkpoint,
      status:
        checkpoint.cursor >= sortedRules.length ? 'completed' : 'in_progress',
      updatedAt: this.now(),
      lastError: null,
    };
    this.jobs.set(checkpoint.jobId, {
      rules: sortedRules,
      batchSize,
      checkpoint: resumed,
    });
    this.telemetry.emit('org_policy_snapshot.resumed', {
      jobId: checkpoint.jobId,
      orgId: checkpoint.orgId,
      cursor: resumed.cursor,
    });
    return { ...resumed };
  }

  processNextBatch(
    jobId: string,
    options: {
      expectedCursor?: number;
      onBatch?: (batch: readonly OrgPolicyRule[], startCursor: number) => void;
    } = {},
  ): SnapshotCheckpointRecord {
    const job = this.requireJob(jobId);
    if (job.checkpoint.status === 'completed') {
      return { ...job.checkpoint };
    }
    if (job.checkpoint.status === 'paused') {
      throw new OrgPolicySnapshotError(
        'INVALID_TRANSITION',
        `job ${jobId} is paused; resume before processing`,
      );
    }
    if (
      options.expectedCursor !== undefined &&
      options.expectedCursor !== job.checkpoint.cursor
    ) {
      throw new OrgPolicySnapshotError(
        'CURSOR_CONFLICT',
        `expected cursor ${options.expectedCursor} but job is at ${job.checkpoint.cursor}`,
      );
    }

    const start = job.checkpoint.cursor;
    const end = Math.min(start + job.batchSize, job.rules.length);
    const batch = job.rules.slice(start, end);

    try {
      options.onBatch?.(batch, start);
      const digests = batch.map(computeCanonicalRuleDigest);
      const nextDigest = advanceDigest(job.checkpoint.runningDigest, digests);
      const nextStatus: SnapshotJobStatus =
        end >= job.rules.length ? 'completed' : 'in_progress';
      job.checkpoint = {
        ...job.checkpoint,
        cursor: end,
        runningDigest: nextDigest,
        status: nextStatus,
        updatedAt: this.now(),
        lastError: null,
      };
      this.telemetry.emit('org_policy_snapshot.batch_processed', {
        jobId,
        cursor: end,
        totalCount: job.rules.length,
      });
      if (nextStatus === 'completed') {
        this.telemetry.emit('org_policy_snapshot.completed', {
          jobId,
          orgId: job.checkpoint.orgId,
          digest: nextDigest,
        });
      }
      return { ...job.checkpoint };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      job.checkpoint = {
        ...job.checkpoint,
        status: 'failed',
        updatedAt: this.now(),
        lastError: message.slice(0, 200),
      };
      this.telemetry.emit('org_policy_snapshot.failed', {
        jobId,
        cursor: start,
        error: job.checkpoint.lastError,
      });
      throw err;
    }
  }

  finalize(jobId: string): CompletedOrgPolicySnapshot {
    const job = this.requireJob(jobId);
    if (job.checkpoint.status !== 'completed') {
      throw new OrgPolicySnapshotError(
        'SNAPSHOT_INCOMPLETE',
        `job ${jobId} is ${job.checkpoint.status} (${job.checkpoint.cursor}/${job.checkpoint.totalCount})`,
      );
    }
    return {
      snapshotId: `snap_${job.checkpoint.orgId}_v${job.checkpoint.policyVersion}_${job.checkpoint.runningDigest.slice(0, 12)}`,
      jobId: job.checkpoint.jobId,
      orgId: job.checkpoint.orgId,
      policyVersion: job.checkpoint.policyVersion,
      ruleCount: job.checkpoint.totalCount,
      digest: job.checkpoint.runningDigest,
      completedAt: job.checkpoint.updatedAt,
    };
  }

  metricsSnapshot(): Readonly<Record<string, number>> {
    return this.telemetry.snapshot();
  }

  private requireJob(jobId: string): InternalJob {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new OrgPolicySnapshotError(
        'JOB_NOT_FOUND',
        `snapshot job ${jobId} does not exist`,
      );
    }
    return job;
  }
}
