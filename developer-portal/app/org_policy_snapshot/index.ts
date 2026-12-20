/**
 * Organization policy snapshot with structured telemetry (#1744).
 *
 * Captures immutable, deterministically ordered org policy snapshots with
 * canonical content checksums, structural diffing, and structured telemetry
 * (JSON log events, counters, and trace spans). Dependency-free and fail-closed.
 */

export type PolicyEffect = 'allow' | 'deny' | 'require_review';

export interface OrgPolicyRuleInput {
  id: string;
  action: string;
  effect: PolicyEffect;
  priority: number;
  maxAmountMinor?: string;
  currencies?: readonly string[];
  enabled?: boolean;
}

export interface OrgPolicyRule {
  readonly id: string;
  readonly action: string;
  readonly effect: PolicyEffect;
  readonly priority: number;
  readonly maxAmountMinor: string | null;
  readonly currencies: readonly string[];
  readonly enabled: boolean;
}

export interface OrgPolicySnapshot {
  readonly version: 1;
  readonly orgId: string;
  readonly revision: number;
  readonly capturedAtMs: number;
  readonly checksum: string;
  readonly rules: readonly OrgPolicyRule[];
}

export interface OrgPolicySnapshotDiff {
  readonly orgId: string;
  readonly fromRevision: number;
  readonly toRevision: number;
  readonly addedRuleIds: readonly string[];
  readonly removedRuleIds: readonly string[];
  readonly modifiedRuleIds: readonly string[];
  readonly unchangedCount: number;
}

export interface OrgPolicyTelemetryRecord {
  readonly timestamp: string;
  readonly event:
    | 'org_policy_snapshot.captured'
    | 'org_policy_snapshot.validation_failed'
    | 'org_policy_snapshot.diffed';
  readonly orgId: string;
  readonly traceId?: string;
  readonly revision?: number;
  readonly ruleCount?: number;
  readonly checksum?: string;
  readonly durationMs: number;
  readonly errorCode?: string;
  readonly diffSummary?: {
    added: number;
    removed: number;
    modified: number;
  };
}

export interface OrgPolicyTelemetryCounters {
  snapshotsCaptured: number;
  validationFailures: number;
  diffsComputed: number;
}

export type OrgPolicySnapshotErrorCode =
  | 'INVALID_ORG_ID'
  | 'INVALID_REVISION'
  | 'INVALID_RULE'
  | 'DUPLICATE_RULE_ID'
  | 'ORG_MISMATCH';

export class OrgPolicySnapshotError extends Error {
  readonly code: OrgPolicySnapshotErrorCode;

  constructor(code: OrgPolicySnapshotErrorCode, message: string) {
    super(message);
    this.name = 'OrgPolicySnapshotError';
    this.code = code;
  }
}

export interface OrgPolicySnapshotCollectorOptions {
  now?: () => number;
  onLog?: (record: OrgPolicyTelemetryRecord) => void;
  onSpan?: (span: {
    name: string;
    traceId?: string;
    durationMs: number;
    attributes: Record<string, string | number | boolean>;
  }) => void;
}

const ORG_ID_PATTERN = /^[A-Za-z0-9._-]{2,64}$/;
const RULE_ID_PATTERN = /^[A-Za-z0-9._:-]{2,64}$/;
const ACTION_PATTERN = /^[a-z][a-z0-9_.:-]{1,63}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const AMOUNT_MINOR_PATTERN = /^(0|[1-9][0-9]{0,18})$/;
const VALID_EFFECTS: readonly PolicyEffect[] = ['allow', 'deny', 'require_review'];

function computeFnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function validateOrgPolicyRule(input: OrgPolicyRuleInput): OrgPolicyRule {
  if (typeof input.id !== 'string' || !RULE_ID_PATTERN.test(input.id.trim())) {
    throw new OrgPolicySnapshotError('INVALID_RULE', `invalid rule id "${String(input.id)}"`);
  }
  if (typeof input.action !== 'string' || !ACTION_PATTERN.test(input.action.trim())) {
    throw new OrgPolicySnapshotError(
      'INVALID_RULE',
      `invalid action "${String(input.action)}" on rule ${input.id}`,
    );
  }
  if (!VALID_EFFECTS.includes(input.effect)) {
    throw new OrgPolicySnapshotError(
      'INVALID_RULE',
      `invalid effect "${String(input.effect)}" on rule ${input.id}`,
    );
  }
  if (!Number.isSafeInteger(input.priority) || input.priority < 0 || input.priority > 10_000) {
    throw new OrgPolicySnapshotError(
      'INVALID_RULE',
      `priority on rule ${input.id} must be an integer between 0 and 10000`,
    );
  }
  if (input.maxAmountMinor !== undefined && !AMOUNT_MINOR_PATTERN.test(input.maxAmountMinor)) {
    throw new OrgPolicySnapshotError(
      'INVALID_RULE',
      `maxAmountMinor on rule ${input.id} must be a non-negative integer string`,
    );
  }

  const currencies: string[] = [];
  if (input.currencies !== undefined) {
    for (const c of input.currencies) {
      if (typeof c !== 'string' || !CURRENCY_PATTERN.test(c)) {
        throw new OrgPolicySnapshotError(
          'INVALID_RULE',
          `invalid currency "${String(c)}" on rule ${input.id}`,
        );
      }
      if (!currencies.includes(c)) currencies.push(c);
    }
    currencies.sort();
  }

  return Object.freeze({
    id: input.id.trim(),
    action: input.action.trim(),
    effect: input.effect,
    priority: input.priority,
    maxAmountMinor: input.maxAmountMinor ?? null,
    currencies: Object.freeze(currencies),
    enabled: input.enabled ?? true,
  });
}

function canonicalRuleSignature(rule: OrgPolicyRule): string {
  return JSON.stringify([
    rule.id,
    rule.action,
    rule.effect,
    rule.priority,
    rule.maxAmountMinor,
    rule.currencies,
    rule.enabled,
  ]);
}

export function diffOrgPolicySnapshots(
  previous: OrgPolicySnapshot,
  next: OrgPolicySnapshot,
): OrgPolicySnapshotDiff {
  if (previous.orgId !== next.orgId) {
    throw new OrgPolicySnapshotError(
      'ORG_MISMATCH',
      `cannot diff snapshots from different orgs (${previous.orgId} vs ${next.orgId})`,
    );
  }
  const prevById = new Map(previous.rules.map((r) => [r.id, r]));
  const nextById = new Map(next.rules.map((r) => [r.id, r]));

  const addedRuleIds: string[] = [];
  const removedRuleIds: string[] = [];
  const modifiedRuleIds: string[] = [];
  let unchangedCount = 0;

  for (const [id, nextRule] of nextById.entries()) {
    const prevRule = prevById.get(id);
    if (!prevRule) {
      addedRuleIds.push(id);
    } else if (canonicalRuleSignature(prevRule) !== canonicalRuleSignature(nextRule)) {
      modifiedRuleIds.push(id);
    } else {
      unchangedCount += 1;
    }
  }

  for (const id of prevById.keys()) {
    if (!nextById.has(id)) removedRuleIds.push(id);
  }

  addedRuleIds.sort();
  removedRuleIds.sort();
  modifiedRuleIds.sort();

  return Object.freeze({
    orgId: next.orgId,
    fromRevision: previous.revision,
    toRevision: next.revision,
    addedRuleIds: Object.freeze(addedRuleIds),
    removedRuleIds: Object.freeze(removedRuleIds),
    modifiedRuleIds: Object.freeze(modifiedRuleIds),
    unchangedCount,
  });
}

export class OrgPolicySnapshotCollector {
  private readonly now: () => number;
  private readonly onLog?: OrgPolicySnapshotCollectorOptions['onLog'];
  private readonly onSpan?: OrgPolicySnapshotCollectorOptions['onSpan'];
  private readonly counters: OrgPolicyTelemetryCounters = {
    snapshotsCaptured: 0,
    validationFailures: 0,
    diffsComputed: 0,
  };

  constructor(options: OrgPolicySnapshotCollectorOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.onLog = options.onLog;
    this.onSpan = options.onSpan;
  }

  getCounters(): Readonly<OrgPolicyTelemetryCounters> {
    return Object.freeze({ ...this.counters });
  }

  capture(input: {
    orgId: string;
    revision: number;
    rules: readonly OrgPolicyRuleInput[];
    traceId?: string;
  }): OrgPolicySnapshot {
    const startedMs = this.now();
    try {
      if (typeof input.orgId !== 'string' || !ORG_ID_PATTERN.test(input.orgId.trim())) {
        throw new OrgPolicySnapshotError('INVALID_ORG_ID', 'orgId must be 2-64 valid identifier characters');
      }
      if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
        throw new OrgPolicySnapshotError('INVALID_REVISION', 'revision must be a positive integer');
      }

      const orgId = input.orgId.trim();
      const seenIds = new Set<string>();
      const normalized = input.rules.map((r) => {
        const rule = validateOrgPolicyRule(r);
        if (seenIds.has(rule.id)) {
          throw new OrgPolicySnapshotError('DUPLICATE_RULE_ID', `duplicate rule id "${rule.id}"`);
        }
        seenIds.add(rule.id);
        return rule;
      });

      normalized.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
      const canonical = JSON.stringify({ orgId, revision: input.revision, rules: normalized });
      const checksum = computeFnv1aHex(canonical);
      const capturedAtMs = this.now();

      const snapshot: OrgPolicySnapshot = Object.freeze({
        version: 1,
        orgId,
        revision: input.revision,
        capturedAtMs,
        checksum,
        rules: Object.freeze(normalized),
      });

      this.counters.snapshotsCaptured += 1;
      const durationMs = Math.max(0, capturedAtMs - startedMs);
      this.onLog?.({
        timestamp: new Date(capturedAtMs).toISOString(),
        event: 'org_policy_snapshot.captured',
        orgId,
        traceId: input.traceId,
        revision: snapshot.revision,
        ruleCount: snapshot.rules.length,
        checksum: snapshot.checksum,
        durationMs,
      });
      this.onSpan?.({
        name: 'org_policy_snapshot.capture',
        traceId: input.traceId,
        durationMs,
        attributes: {
          orgId,
          revision: snapshot.revision,
          ruleCount: snapshot.rules.length,
          checksum: snapshot.checksum,
          ok: true,
        },
      });
      return snapshot;
    } catch (error) {
      this.counters.validationFailures += 1;
      const endedMs = this.now();
      const durationMs = Math.max(0, endedMs - startedMs);
      const errorCode = error instanceof OrgPolicySnapshotError ? error.code : 'UNKNOWN_ERROR';
      this.onLog?.({
        timestamp: new Date(endedMs).toISOString(),
        event: 'org_policy_snapshot.validation_failed',
        orgId: typeof input.orgId === 'string' ? input.orgId : '',
        traceId: input.traceId,
        durationMs,
        errorCode,
      });
      this.onSpan?.({
        name: 'org_policy_snapshot.capture',
        traceId: input.traceId,
        durationMs,
        attributes: { ok: false, errorCode },
      });
      throw error;
    }
  }

  diff(
    previous: OrgPolicySnapshot,
    next: OrgPolicySnapshot,
    options: { traceId?: string } = {},
  ): OrgPolicySnapshotDiff {
    const startedMs = this.now();
    const result = diffOrgPolicySnapshots(previous, next);
    const endedMs = this.now();
    const durationMs = Math.max(0, endedMs - startedMs);
    this.counters.diffsComputed += 1;
    this.onLog?.({
      timestamp: new Date(endedMs).toISOString(),
      event: 'org_policy_snapshot.diffed',
      orgId: next.orgId,
      traceId: options.traceId,
      revision: next.revision,
      durationMs,
      diffSummary: {
        added: result.addedRuleIds.length,
        removed: result.removedRuleIds.length,
        modified: result.modifiedRuleIds.length,
      },
    });
    return result;
  }
}
