/**
 * Secret rotation fan-out with partial-failure semantics (#1733).
 *
 * `SecretRotationService` owns one secret's state machine (stage, dual-active
 * overlap, verify, commit, roll back). A rotation is only safe to commit once
 * every consumer of the secret has the new key, and consumers fail
 * independently. This orchestrator drives the service through a rotation that
 * must reach a set of distribution targets:
 *
 * 1. Stage the new key and open the dual-active overlap, so both keys are
 *    accepted everywhere while the new one is rolled out.
 * 2. Install the new key on every target, retrying each failing target up to
 *    `maxAttempts` while its error is retryable (`SecretTargetError` with
 *    `retryable: false` is not retried; any other error is).
 * 3. Settle:
 *      committed                every target has the key; the rotation is committed
 *      committed_with_warnings  every required target has it, an optional one does not
 *      partial                  a required target is missing; the rotation stays dual-active,
 *                               the old key keeps working, `resume` retries only the missing targets
 *      rolled_back              `abort` (or an expired overlap) removed the new key everywhere
 *      rollback_incomplete      a target still holds the new key after rollback; see the runbook
 *
 * The new key's plaintext is held in memory only while the rotation is open,
 * handed to targets, and dropped on commit or rollback. It never reaches
 * results, events, logs, metrics, traces or receipts, which carry the key id
 * and SHA-256 fingerprint instead.
 *
 * Every step can be written to the audit receipt chain through `receipts`
 * (the shape matches `contracts/receipt_chain/secret_rotation`), and every
 * target outcome and settlement is logged, counted and traced through
 * `observability`.
 */
import type { SecretRotationRecord } from './secret_rotation/index.js';
import { fingerprintSecret, type SecretRotationService } from '../services/secret_rotation.js';

export const DEFAULT_TARGET_MAX_ATTEMPTS = 3;
const ROTATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TARGET_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const REASON_MAX = 200;

/** Thrown by a target to say whether trying again can help. */
export class SecretTargetError extends Error {
  readonly retryable: boolean;

  constructor(message: string, options: { retryable: boolean }) {
    super(message);
    this.name = 'SecretTargetError';
    this.retryable = options.retryable;
  }
}

export interface SecretDistributionTarget {
  id: string;
  /** Optional targets may miss the key without blocking the commit. */
  required: boolean;
  /** Must be idempotent: installing the same keyId twice is a no-op. */
  install(request: { secretId: string; rotationId: string; keyId: string; plaintext: string }): Promise<void>;
  /** Must be idempotent: removing an absent key succeeds. */
  uninstall(request: { secretId: string; rotationId: string; keyId: string }): Promise<void>;
}

export type SecretRotationFanoutErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_TARGETS'
  | 'ROTATION_EXISTS'
  | 'ROTATION_NOT_FOUND'
  | 'ROTATION_CLOSED'
  | 'ROTATION_IN_PROGRESS';

export class SecretRotationFanoutError extends Error {
  readonly code: SecretRotationFanoutErrorCode;

  constructor(code: SecretRotationFanoutErrorCode, message: string) {
    super(message);
    this.name = 'SecretRotationFanoutError';
    this.code = code;
  }
}

export type FanoutStatus = 'committed' | 'committed_with_warnings' | 'partial' | 'rolled_back' | 'rollback_incomplete';
export type TargetStatus = 'pending' | 'installed' | 'install_failed' | 'uninstalled' | 'uninstall_failed';

export interface TargetOutcome {
  targetId: string;
  required: boolean;
  status: TargetStatus;
  attempts: number;
  retryable?: boolean;
  error?: string;
}

export interface FanoutReport {
  rotationId: string;
  secretId: string;
  status: FanoutStatus;
  /** The key being rotated in. */
  keyId: string;
  fingerprint: string;
  targets: TargetOutcome[];
  /** Required targets that still lack the new key. */
  missingRequired: string[];
  /** Targets that still hold the new key after a rollback. */
  strandedTargets: string[];
  record: SecretRotationRecord;
}

/** One audit step; structurally the input of `appendRotationReceipt`. */
export interface SecretRotationReceiptInput {
  rotationId: string;
  secretId: string;
  action: 'staged' | 'installed' | 'install_failed' | 'committed' | 'uninstalled' | 'uninstall_failed' | 'rolled_back';
  keyId: string;
  fingerprint: string;
  targets?: Array<{ targetId: string; required: boolean }>;
  targetId?: string;
  attempt?: number;
  reason?: string;
  issuedAt: number;
}

export interface FanoutLog {
  level: 'info' | 'warn' | 'error';
  event: string;
  rotationId: string;
  secretId: string;
  targetId?: string;
  attempt?: number;
  status?: string;
  reason?: string;
  correlationId?: string;
  timestamp: string;
}

export interface FanoutMetric {
  name:
    | 'secret_rotation.fanout.target_install'
    | 'secret_rotation.fanout.target_uninstall'
    | 'secret_rotation.fanout.settled'
    | 'secret_rotation.fanout.receipt_failed';
  value: number;
  tags: Record<string, string>;
}

export interface FanoutSpan {
  name: 'secret_rotation.fanout.rotate' | 'secret_rotation.fanout.resume' | 'secret_rotation.fanout.abort';
  rotationId: string;
  secretId: string;
  correlationId?: string;
  durationMs: number;
  status: 'ok' | 'error';
  attributes: Record<string, string | number>;
}

export interface FanoutObservability {
  onLog?: (entry: FanoutLog) => void;
  onMetric?: (metric: FanoutMetric) => void;
  onTrace?: (span: FanoutSpan) => void;
}

export interface SecretRotationFanoutOptions {
  service: SecretRotationService;
  targets: readonly SecretDistributionTarget[];
  /** Recorded as the actor on every state transition. */
  actor: string;
  maxAttempts?: number;
  receipts?: (receipt: SecretRotationReceiptInput) => void | Promise<void>;
  observability?: FanoutObservability;
  now?: () => Date;
}

export interface RotateInput {
  secretId: string;
  rotationId: string;
  overlapMs?: number;
  correlationId?: string;
  /** Supply the new key's plaintext; generated by the service when omitted. */
  stagedPlaintext?: string;
}

interface OpenRotation {
  rotationId: string;
  secretId: string;
  keyId: string;
  fingerprint: string;
  plaintext: string | null;
  correlationId?: string;
  targets: Map<string, TargetOutcome>;
  closed?: FanoutStatus;
}

function fail(code: SecretRotationFanoutErrorCode, message: string): never {
  throw new SecretRotationFanoutError(code, message);
}

function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > REASON_MAX ? message.slice(0, REASON_MAX) : message;
}

export function createSecretRotationFanout(options: SecretRotationFanoutOptions) {
  const { service, actor } = options;
  const maxAttempts = options.maxAttempts ?? DEFAULT_TARGET_MAX_ATTEMPTS;
  const clock = options.now ?? (() => new Date());
  const hooks = options.observability ?? {};
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) fail('INVALID_TARGETS', 'maxAttempts must be 1-10');
  if (typeof actor !== 'string' || actor.trim().length === 0) fail('INVALID_INPUT', 'actor is required');
  if (options.targets.length === 0) fail('INVALID_TARGETS', 'at least one target is required');
  const targets = new Map<string, SecretDistributionTarget>();
  for (const target of options.targets) {
    if (!TARGET_ID.test(target.id)) fail('INVALID_TARGETS', `target id ${target.id} is invalid`);
    if (targets.has(target.id)) fail('INVALID_TARGETS', `target ${target.id} is listed twice`);
    targets.set(target.id, target);
  }
  if (![...targets.values()].some((target) => target.required)) fail('INVALID_TARGETS', 'at least one target must be required');

  const rotations = new Map<string, OpenRotation>();
  const busy = new Set<string>();

  function safe(call: () => void) {
    try {
      call();
    } catch {
      // Observability must never break a rotation.
    }
  }

  function log(level: FanoutLog['level'], event: string, rotation: OpenRotation, fields: Partial<FanoutLog> = {}) {
    safe(() =>
      hooks.onLog?.({
        level,
        event,
        rotationId: rotation.rotationId,
        secretId: rotation.secretId,
        correlationId: rotation.correlationId,
        timestamp: clock().toISOString(),
        ...fields,
      }),
    );
  }

  function metric(name: FanoutMetric['name'], tags: Record<string, string>) {
    safe(() => hooks.onMetric?.({ name, value: 1, tags }));
  }

  async function receipt(rotation: OpenRotation, input: Omit<SecretRotationReceiptInput, 'rotationId' | 'secretId' | 'keyId' | 'fingerprint' | 'issuedAt'>) {
    if (!options.receipts) return;
    try {
      await options.receipts({
        rotationId: rotation.rotationId,
        secretId: rotation.secretId,
        keyId: rotation.keyId,
        fingerprint: rotation.fingerprint,
        issuedAt: Math.floor(clock().getTime() / 1000),
        ...input,
      });
    } catch (error) {
      metric('secret_rotation.fanout.receipt_failed', { action: input.action });
      log('error', 'secret_rotation.fanout.receipt_failed', rotation, { reason: reasonOf(error), status: input.action });
    }
  }

  async function installOn(rotation: OpenRotation, outcome: TargetOutcome) {
    const target = targets.get(outcome.targetId)!;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      outcome.attempts += 1;
      try {
        await target.install({ secretId: rotation.secretId, rotationId: rotation.rotationId, keyId: rotation.keyId, plaintext: rotation.plaintext! });
        Object.assign(outcome, { status: 'installed' });
        delete outcome.error;
        delete outcome.retryable;
        metric('secret_rotation.fanout.target_install', { target: target.id, outcome: 'installed' });
        log('info', 'secret_rotation.fanout.target_installed', rotation, { targetId: target.id, attempt: outcome.attempts });
        await receipt(rotation, { action: 'installed', targetId: target.id, attempt: outcome.attempts });
        return;
      } catch (error) {
        const retryable = error instanceof SecretTargetError ? error.retryable : true;
        Object.assign(outcome, { status: 'install_failed', retryable, error: reasonOf(error) });
        metric('secret_rotation.fanout.target_install', { target: target.id, outcome: 'failed' });
        log(retryable && attempt < maxAttempts ? 'warn' : 'error', 'secret_rotation.fanout.target_install_failed', rotation, {
          targetId: target.id,
          attempt: outcome.attempts,
          reason: outcome.error,
        });
        await receipt(rotation, { action: 'install_failed', targetId: target.id, attempt: outcome.attempts, reason: outcome.error });
        if (!retryable) return;
      }
    }
  }

  function report(rotation: OpenRotation, status: FanoutStatus): FanoutReport {
    const outcomes = [...rotation.targets.values()].map((outcome) => ({ ...outcome }));
    return {
      rotationId: rotation.rotationId,
      secretId: rotation.secretId,
      status,
      keyId: rotation.keyId,
      fingerprint: rotation.fingerprint,
      targets: outcomes,
      missingRequired: outcomes.filter((t) => t.required && t.status !== 'installed').map((t) => t.targetId),
      strandedTargets: outcomes.filter((t) => t.status === 'installed' || t.status === 'uninstall_failed').map((t) => t.targetId),
      record: service.getRecord(rotation.secretId)!,
    };
  }

  async function rollBack(rotation: OpenRotation, reason: string): Promise<FanoutReport> {
    for (const outcome of rotation.targets.values()) {
      if (outcome.status !== 'installed' && outcome.status !== 'uninstall_failed') continue;
      try {
        await targets.get(outcome.targetId)!.uninstall({ secretId: rotation.secretId, rotationId: rotation.rotationId, keyId: rotation.keyId });
        outcome.status = 'uninstalled';
        delete outcome.error;
        metric('secret_rotation.fanout.target_uninstall', { target: outcome.targetId, outcome: 'uninstalled' });
        await receipt(rotation, { action: 'uninstalled', targetId: outcome.targetId, reason });
      } catch (error) {
        Object.assign(outcome, { status: 'uninstall_failed', error: reasonOf(error) });
        metric('secret_rotation.fanout.target_uninstall', { target: outcome.targetId, outcome: 'failed' });
        log('error', 'secret_rotation.fanout.target_uninstall_failed', rotation, { targetId: outcome.targetId, reason: outcome.error });
        await receipt(rotation, { action: 'uninstall_failed', targetId: outcome.targetId, reason: outcome.error });
      }
    }
    const record = service.getRecord(rotation.secretId)!;
    if (record.state !== 'rolled_back' && record.stagedKey?.keyId === rotation.keyId) {
      await service.rollbackRotation({ secretId: rotation.secretId, actor, reason, correlationId: rotation.correlationId });
    }
    await receipt(rotation, { action: 'rolled_back', reason });
    rotation.plaintext = null;
    const stranded = [...rotation.targets.values()].some((t) => t.status === 'uninstall_failed');
    return settle(rotation, stranded ? 'rollback_incomplete' : 'rolled_back', reason);
  }

  function settle(rotation: OpenRotation, status: FanoutStatus, reason?: string): FanoutReport {
    if (status !== 'partial') rotation.closed = status;
    metric('secret_rotation.fanout.settled', { status });
    log(status === 'committed' ? 'info' : status === 'rollback_incomplete' ? 'error' : 'warn', 'secret_rotation.fanout.settled', rotation, {
      status,
      ...(reason ? { reason } : {}),
    });
    return report(rotation, status);
  }

  /** Install on pending/failed targets, then commit if every required target has the key. */
  async function distribute(rotation: OpenRotation): Promise<FanoutReport> {
    const expired = await service.settleExpiredOverlap(rotation.secretId, actor);
    if (expired.expired) return rollBack(rotation, 'overlap window expired before every required target had the key');

    for (const outcome of rotation.targets.values()) {
      if (outcome.status !== 'installed') await installOn(rotation, outcome);
    }
    const outcomes = [...rotation.targets.values()];
    if (outcomes.some((t) => t.required && t.status !== 'installed')) return settle(rotation, 'partial');

    await service.verifyStagedSecret({ secretId: rotation.secretId, actor, correlationId: rotation.correlationId });
    await service.commitRotation({ secretId: rotation.secretId, actor, correlationId: rotation.correlationId });
    await receipt(rotation, { action: 'committed' });
    rotation.plaintext = null;
    return settle(rotation, outcomes.every((t) => t.status === 'installed') ? 'committed' : 'committed_with_warnings');
  }

  async function traced<T extends FanoutReport>(
    name: FanoutSpan['name'],
    ids: { rotationId: string; secretId: string; correlationId?: string },
    task: () => Promise<T>,
  ): Promise<T> {
    if (busy.has(ids.secretId)) fail('ROTATION_IN_PROGRESS', `secret ${ids.secretId} has a rotation call in flight`);
    busy.add(ids.secretId);
    const started = Date.now();
    // Copy only the ids: callers pass their input or rotation, which hold the plaintext.
    const span = { rotationId: ids.rotationId, secretId: ids.secretId, correlationId: ids.correlationId };
    try {
      const result = await task();
      safe(() =>
        hooks.onTrace?.({ name, ...span, durationMs: Date.now() - started, status: 'ok', attributes: { status: result.status, targets: result.targets.length } }),
      );
      return result;
    } catch (error) {
      safe(() =>
        hooks.onTrace?.({ name, ...span, durationMs: Date.now() - started, status: 'error', attributes: { error: reasonOf(error) } }),
      );
      throw error;
    } finally {
      busy.delete(ids.secretId);
    }
  }

  function open(rotationId: unknown): OpenRotation {
    if (typeof rotationId !== 'string' || !ROTATION_ID.test(rotationId)) fail('INVALID_INPUT', 'rotationId is invalid');
    const rotation = rotations.get(rotationId);
    if (!rotation) fail('ROTATION_NOT_FOUND', `rotation ${rotationId} is unknown`);
    if (rotation.closed && rotation.closed !== 'rollback_incomplete') fail('ROTATION_CLOSED', `rotation ${rotationId} is ${rotation.closed}`);
    return rotation;
  }

  return {
    /** Stage a new key, open the overlap and install it on every target. */
    async rotate(input: RotateInput): Promise<FanoutReport> {
      if (typeof input !== 'object' || input === null) fail('INVALID_INPUT', 'rotation input is required');
      if (typeof input.rotationId !== 'string' || !ROTATION_ID.test(input.rotationId)) fail('INVALID_INPUT', 'rotationId is invalid');
      if (rotations.has(input.rotationId)) fail('ROTATION_EXISTS', `rotation ${input.rotationId} was already started`);
      const record = service.getRecord(input.secretId);
      if (!record) fail('INVALID_INPUT', `secret ${input.secretId} is not registered`);

      return traced('secret_rotation.fanout.rotate', input, async () => {
        if (record.state === 'rolled_back') {
          await service.resetToIdle({ secretId: input.secretId, actor, reason: 'new rotation', correlationId: input.correlationId });
        }
        const { record: stagedRecord, stagedPlaintext } = await service.stageNewSecret({
          secretId: input.secretId,
          actor,
          stagedPlaintext: input.stagedPlaintext,
          correlationId: input.correlationId,
        });
        await service.activateDualActive({ secretId: input.secretId, actor, overlapMs: input.overlapMs, correlationId: input.correlationId });

        const rotation: OpenRotation = {
          rotationId: input.rotationId,
          secretId: input.secretId,
          keyId: stagedRecord.stagedKey!.keyId,
          fingerprint: fingerprintSecret(stagedPlaintext),
          plaintext: stagedPlaintext,
          correlationId: input.correlationId,
          targets: new Map(
            [...targets.values()].map((target) => [
              target.id,
              { targetId: target.id, required: target.required, status: 'pending' as TargetStatus, attempts: 0 },
            ]),
          ),
        };
        rotations.set(rotation.rotationId, rotation);
        log('info', 'secret_rotation.fanout.started', rotation, { status: 'dual_active' });
        await receipt(rotation, {
          action: 'staged',
          targets: [...targets.values()].map((target) => ({ targetId: target.id, required: target.required })),
        });
        return distribute(rotation);
      });
    },

    /** Retry the targets that do not have the key yet; finishes a rollback that left targets stranded. */
    async resume(rotationId: string): Promise<FanoutReport> {
      const rotation = open(rotationId);
      return traced('secret_rotation.fanout.resume', rotation, () =>
        rotation.closed === 'rollback_incomplete' ? rollBack(rotation, 'retrying rollback cleanup') : distribute(rotation),
      );
    },

    /** Give up on the rotation: remove the new key from every target and keep the old key. */
    async abort(rotationId: string, reason: string): Promise<FanoutReport> {
      if (typeof reason !== 'string' || reason.trim().length === 0 || reason.length > REASON_MAX) {
        fail('INVALID_INPUT', `abort needs a reason of at most ${REASON_MAX} characters`);
      }
      const rotation = open(rotationId);
      return traced('secret_rotation.fanout.abort', rotation, () => rollBack(rotation, reason.trim()));
    },

    status(rotationId: string): FanoutReport | null {
      const rotation = rotations.get(rotationId);
      if (!rotation) return null;
      const missing = [...rotation.targets.values()].some((t) => t.required && t.status !== 'installed');
      return report(rotation, rotation.closed ?? (missing ? 'partial' : 'committed'));
    },
  };
}

export type SecretRotationFanout = ReturnType<typeof createSecretRotationFanout>;
