/**
 * Secret rotation receipt chain with partial-failure semantics (#1733).
 *
 * Rotating a shared secret means installing the new key on every consumer
 * (targets such as the webhook signer, the API gateway or a worker pool)
 * before anyone may rely on it alone. Installs fail independently, so a
 * rotation can be half done. This module is the audit contract for that: every
 * step of a rotation is recorded as a receipt that commits to the previous
 * receipt's digest, so a missing, reordered or edited step breaks the chain,
 * and `summarizeRotation` replays a rotation's receipts under these rules:
 *
 * - `staged` opens a rotation and lists its targets, each required or optional.
 * - Each target then gets `installed` or `install_failed` receipts; a failed
 *   target may be retried, so the latest receipt per target wins.
 * - `committed` is only valid once every required target is installed. Until
 *   then the rotation is `partial` and the old key must stay trusted.
 * - An aborted or expired rotation uninstalls the new key from every target
 *   that has it (`uninstalled` / `uninstall_failed`) and closes with
 *   `rolled_back`. If any target still holds the new key the rotation is
 *   `rollback_incomplete` and needs an operator (see RUNBOOK.md).
 *
 * Receipts carry the key's SHA-256 fingerprint, never secret material.
 */

export const SECRET_ROTATION_RECEIPT_VERSION = 1;
export const GENESIS_RECEIPT_DIGEST = '0'.repeat(64);
export const MAX_TARGETS = 64;

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TARGET = /^[a-z][a-z0-9_-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const REASON_MAX = 200;

export type RotationAction =
  | 'staged'
  | 'installed'
  | 'install_failed'
  | 'committed'
  | 'uninstalled'
  | 'uninstall_failed'
  | 'rolled_back';

const TARGET_ACTIONS = new Set<RotationAction>(['installed', 'install_failed', 'uninstalled', 'uninstall_failed']);

export interface RotationTargetSpec {
  targetId: string;
  required: boolean;
}

export interface SecretRotationReceiptInput {
  rotationId: string;
  secretId: string;
  action: RotationAction;
  /** Id of the key being rotated in. */
  keyId: string;
  /** SHA-256 hex of the new key material. */
  fingerprint: string;
  /** Only on `staged`. */
  targets?: RotationTargetSpec[];
  /** Only on target actions. */
  targetId?: string;
  attempt?: number;
  /** Short failure or rollback reason; never secret material. */
  reason?: string;
  /** Unix seconds. */
  issuedAt: number;
}

export interface SecretRotationReceipt extends SecretRotationReceiptInput {
  version: typeof SECRET_ROTATION_RECEIPT_VERSION;
  sequence: number;
  previousDigest: string;
  digest: string;
}

export type SecretRotationReceiptErrorCode = 'MALFORMED' | 'CHAIN_BROKEN' | 'ILLEGAL_TRANSITION';

export class SecretRotationReceiptError extends Error {
  readonly code: SecretRotationReceiptErrorCode;
  readonly index?: number;

  constructor(code: SecretRotationReceiptErrorCode, message: string, index?: number) {
    super(message);
    this.name = 'SecretRotationReceiptError';
    this.code = code;
    this.index = index;
  }
}

function malformed(message: string): never {
  throw new SecretRotationReceiptError('MALFORMED', message);
}

export function validateReceiptInput(input: SecretRotationReceiptInput): void {
  if (!ID.test(input.rotationId)) malformed('rotationId is invalid');
  if (!ID.test(input.secretId)) malformed('secretId is invalid');
  if (!ID.test(input.keyId)) malformed('keyId is invalid');
  if (!HEX64.test(input.fingerprint)) malformed('fingerprint must be a lowercase SHA-256 hex digest');
  if (!Number.isSafeInteger(input.issuedAt) || input.issuedAt < 0) malformed('issuedAt must be unix seconds');
  if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > REASON_MAX)) {
    malformed(`reason must be at most ${REASON_MAX} characters`);
  }
  if (input.attempt !== undefined && (!Number.isSafeInteger(input.attempt) || input.attempt < 1)) malformed('attempt must be >= 1');
  if (input.action === 'staged') {
    const targets = input.targets;
    if (!Array.isArray(targets) || targets.length === 0 || targets.length > MAX_TARGETS) {
      malformed(`staged needs 1-${MAX_TARGETS} targets`);
    }
    const seen = new Set<string>();
    for (const target of targets) {
      if (!TARGET.test(target.targetId) || typeof target.required !== 'boolean') malformed('target is invalid');
      if (seen.has(target.targetId)) malformed(`target ${target.targetId} is listed twice`);
      seen.add(target.targetId);
    }
    if (!targets.some((target) => target.required)) malformed('at least one target must be required');
  } else if (input.targets !== undefined) {
    malformed('targets are only allowed on staged');
  }
  if (TARGET_ACTIONS.has(input.action)) {
    if (!input.targetId || !TARGET.test(input.targetId)) malformed(`${input.action} needs a targetId`);
  } else if (input.targetId !== undefined) {
    malformed(`${input.action} cannot name a target`);
  } else if (!['staged', 'committed', 'rolled_back'].includes(input.action)) {
    malformed(`unknown action ${String(input.action)}`);
  }
}

function canonical(body: Omit<SecretRotationReceipt, 'digest'>): string {
  // Fixed field order; absent optional fields are encoded as null.
  return JSON.stringify([
    body.version,
    body.sequence,
    body.previousDigest,
    body.rotationId,
    body.secretId,
    body.action,
    body.keyId,
    body.fingerprint,
    body.targets?.map((target) => [target.targetId, target.required]) ?? null,
    body.targetId ?? null,
    body.attempt ?? null,
    body.reason ?? null,
    body.issuedAt,
  ]);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function appendRotationReceipt(
  previous: SecretRotationReceipt | null,
  input: SecretRotationReceiptInput,
): Promise<SecretRotationReceipt> {
  validateReceiptInput(input);
  const body: Omit<SecretRotationReceipt, 'digest'> = {
    version: SECRET_ROTATION_RECEIPT_VERSION,
    sequence: previous ? previous.sequence + 1 : 0,
    previousDigest: previous ? previous.digest : GENESIS_RECEIPT_DIGEST,
    rotationId: input.rotationId,
    secretId: input.secretId,
    action: input.action,
    keyId: input.keyId,
    fingerprint: input.fingerprint,
    ...(input.targets ? { targets: input.targets.map((target) => ({ ...target })) } : {}),
    ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
    ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    issuedAt: input.issuedAt,
  };
  return { ...body, digest: await sha256Hex(canonical(body)) };
}

/** Check sequence, links and digests. Throws `CHAIN_BROKEN` with the first bad index. */
export async function verifyRotationReceiptChain(receipts: readonly SecretRotationReceipt[]): Promise<void> {
  let previous: SecretRotationReceipt | null = null;
  for (const [index, receipt] of receipts.entries()) {
    try {
      validateReceiptInput(receipt);
    } catch (error) {
      throw new SecretRotationReceiptError('CHAIN_BROKEN', `receipt ${index} is malformed: ${(error as Error).message}`, index);
    }
    const expectedSequence = previous ? previous.sequence + 1 : 0;
    const expectedPrevious = previous ? previous.digest : GENESIS_RECEIPT_DIGEST;
    if (receipt.version !== SECRET_ROTATION_RECEIPT_VERSION || receipt.sequence !== expectedSequence) {
      throw new SecretRotationReceiptError('CHAIN_BROKEN', `receipt ${index} has sequence ${receipt.sequence}, expected ${expectedSequence}`, index);
    }
    if (receipt.previousDigest !== expectedPrevious) {
      throw new SecretRotationReceiptError('CHAIN_BROKEN', `receipt ${index} does not link to the previous receipt`, index);
    }
    const { digest, ...body } = receipt;
    if ((await sha256Hex(canonical(body))) !== digest) {
      throw new SecretRotationReceiptError('CHAIN_BROKEN', `receipt ${index} digest does not match its contents`, index);
    }
    previous = receipt;
  }
}

export type TargetState = 'pending' | 'installed' | 'install_failed' | 'uninstalled' | 'uninstall_failed';

export type RotationStatus = 'partial' | 'committed' | 'rolling_back' | 'rolled_back' | 'rollback_incomplete';

export interface RotationSummary {
  rotationId: string;
  secretId: string;
  keyId: string;
  fingerprint: string;
  status: RotationStatus;
  targets: Array<RotationTargetSpec & { state: TargetState; attempts: number; reason?: string }>;
  /** Required targets that do not have the new key yet. */
  missingRequired: string[];
  /** Targets that still hold the new key after a rollback started. */
  strandedTargets: string[];
}

function illegal(index: number, message: string): never {
  throw new SecretRotationReceiptError('ILLEGAL_TRANSITION', message, index);
}

/**
 * Replay one rotation's receipts (other rotations in the chain are ignored)
 * and return where it stands. Throws `ILLEGAL_TRANSITION` for a sequence the
 * rules above forbid, e.g. a commit while a required target is missing.
 */
export function summarizeRotation(receipts: readonly SecretRotationReceipt[], rotationId: string): RotationSummary | null {
  let summary: RotationSummary | null = null;
  const byTarget = new Map<string, RotationSummary['targets'][number]>();
  const holdsKey = (state: TargetState) => state === 'installed' || state === 'uninstall_failed';
  const refresh = (current: RotationSummary) => {
    current.missingRequired = current.targets.filter((t) => t.required && t.state !== 'installed').map((t) => t.targetId);
    current.strandedTargets = current.targets.filter((t) => holdsKey(t.state)).map((t) => t.targetId);
  };

  for (const [index, receipt] of receipts.entries()) {
    if (receipt.rotationId !== rotationId) continue;
    if (!summary) {
      if (receipt.action !== 'staged') illegal(index, `rotation ${rotationId} must start with staged`);
      summary = {
        rotationId,
        secretId: receipt.secretId,
        keyId: receipt.keyId,
        fingerprint: receipt.fingerprint,
        status: 'partial',
        targets: receipt.targets!.map((target) => ({ ...target, state: 'pending' as TargetState, attempts: 0 })),
        missingRequired: [],
        strandedTargets: [],
      };
      for (const target of summary.targets) byTarget.set(target.targetId, target);
      refresh(summary);
      continue;
    }
    if (receipt.secretId !== summary.secretId || receipt.keyId !== summary.keyId || receipt.fingerprint !== summary.fingerprint) {
      illegal(index, `receipt ${index} names a different secret or key than rotation ${rotationId}`);
    }
    if (summary.status === 'committed' || summary.status === 'rolled_back') {
      illegal(index, `rotation ${rotationId} is already ${summary.status}`);
    }
    const target = receipt.targetId ? byTarget.get(receipt.targetId) : undefined;
    if (receipt.targetId && !target) illegal(index, `target ${receipt.targetId} is not part of rotation ${rotationId}`);
    const rollingBack = summary.status === 'rolling_back' || summary.status === 'rollback_incomplete';

    switch (receipt.action) {
      case 'staged':
        illegal(index, `rotation ${rotationId} is staged twice`);
      case 'installed':
      case 'install_failed':
        if (rollingBack) illegal(index, `cannot install on ${receipt.targetId} while rolling back`);
        if (target!.state === 'installed') illegal(index, `target ${receipt.targetId} is already installed`);
        target!.state = receipt.action;
        target!.attempts += 1;
        target!.reason = receipt.reason;
        break;
      case 'committed':
        if (rollingBack) illegal(index, `cannot commit rotation ${rotationId} while rolling back`);
        if (summary.missingRequired.length > 0) {
          illegal(index, `cannot commit: required targets ${summary.missingRequired.join(', ')} are not installed`);
        }
        summary.status = 'committed';
        break;
      case 'uninstalled':
      case 'uninstall_failed':
        if (!holdsKey(target!.state)) illegal(index, `target ${receipt.targetId} does not hold the key`);
        summary.status = 'rolling_back';
        target!.state = receipt.action;
        target!.reason = receipt.reason;
        break;
      case 'rolled_back':
        summary.status = 'rolled_back';
        break;
    }
    refresh(summary);
    if (summary.status === 'rolled_back' && summary.strandedTargets.length > 0) summary.status = 'rollback_incomplete';
  }
  return summary;
}
