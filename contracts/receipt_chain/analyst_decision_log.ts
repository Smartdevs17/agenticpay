/**
 * Hash-chained analyst decision log for batch payouts (#1768).
 *
 * Every analyst decision on a payout item is appended as an entry whose digest
 * commits to the previous entry's digest, so removing, reordering or editing a
 * decision breaks the chain. Digests use Web Crypto SHA-256 over a fixed field
 * order, so the chain verifies the same way in Node, workers and browsers.
 */

export const ANALYST_DECISION_GENESIS_DIGEST = '0'.repeat(64);
export const ANALYST_DECISION_FIELDS = [
  'seq',
  'decisionId',
  'batchId',
  'itemId',
  'analystId',
  'decision',
  'reason',
  'at',
  'previousDigest',
] as const;

export type AnalystDecisionKind = 'approve' | 'reject' | 'hold' | 'release';

export const ANALYST_DECISION_KINDS: readonly AnalystDecisionKind[] = ['approve', 'reject', 'hold', 'release'];

export interface AnalystDecisionInput {
  decisionId: string;
  batchId: string;
  itemId: string;
  analystId: string;
  decision: AnalystDecisionKind;
  reason?: string;
  /** Unix seconds. */
  at: number;
}

export interface AnalystDecisionLogEntry extends AnalystDecisionInput {
  seq: number;
  previousDigest: string;
  digest: string;
}

export type AnalystDecisionLogErrorCode = 'INVALID_DECISION';

export class AnalystDecisionLogError extends Error {
  readonly code: AnalystDecisionLogErrorCode;

  constructor(message: string) {
    super(message);
    this.name = 'AnalystDecisionLogError';
    this.code = 'INVALID_DECISION';
  }
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_REASON_LENGTH = 500;

function isSafeObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateAnalystDecisionInput(input: unknown): AnalystDecisionInput {
  if (!isSafeObject(input)) throw new AnalystDecisionLogError('decision must be an object');
  for (const field of ['decisionId', 'batchId', 'itemId', 'analystId'] as const) {
    const value = input[field];
    if (typeof value !== 'string' || !ID.test(value)) throw new AnalystDecisionLogError(`${field} is invalid`);
  }
  if (typeof input.decision !== 'string' || !ANALYST_DECISION_KINDS.includes(input.decision as AnalystDecisionKind)) {
    throw new AnalystDecisionLogError('decision must be approve, reject, hold or release');
  }
  if (typeof input.at !== 'number' || !Number.isSafeInteger(input.at) || input.at < 0) {
    throw new AnalystDecisionLogError('at must be a unix timestamp in seconds');
  }
  if (input.reason !== undefined) {
    if (typeof input.reason !== 'string') throw new AnalystDecisionLogError('reason must be a string');
    const reason = input.reason.trim();
    if (reason.length === 0 || reason.length > MAX_REASON_LENGTH) {
      throw new AnalystDecisionLogError(`reason must be 1-${MAX_REASON_LENGTH} characters`);
    }
  }
  if (input.decision === 'reject' && input.reason === undefined) {
    throw new AnalystDecisionLogError('reject requires a reason');
  }
  return {
    decisionId: input.decisionId as string,
    batchId: input.batchId as string,
    itemId: input.itemId as string,
    analystId: input.analystId as string,
    decision: input.decision as AnalystDecisionKind,
    ...(typeof input.reason === 'string' ? { reason: input.reason.trim() } : {}),
    at: input.at as number,
  };
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256(value: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
}

/** Digest of one entry, binding it to the previous entry's digest. */
export async function digestAnalystDecision(
  entry: Omit<AnalystDecisionLogEntry, 'digest'>,
): Promise<string> {
  const canonical = JSON.stringify({
    seq: entry.seq,
    decisionId: entry.decisionId,
    batchId: entry.batchId,
    itemId: entry.itemId,
    analystId: entry.analystId,
    decision: entry.decision,
    reason: entry.reason ?? null,
    at: entry.at,
    previousDigest: entry.previousDigest,
  });
  return sha256(canonical);
}

/** Append one validated decision after the last entry in `log`. */
export async function appendAnalystDecision(
  log: readonly AnalystDecisionLogEntry[],
  input: AnalystDecisionInput | unknown,
): Promise<AnalystDecisionLogEntry> {
  const validated = validateAnalystDecisionInput(input);
  const previous = log[log.length - 1];
  if (previous && log.some((entry) => entry.decisionId === validated.decisionId)) {
    throw new AnalystDecisionLogError(`decision ${validated.decisionId} is already in the log`);
  }
  if (previous && validated.at < previous.at) {
    throw new AnalystDecisionLogError('decision time must not go backwards');
  }
  const body: Omit<AnalystDecisionLogEntry, 'digest'> = {
    ...validated,
    seq: previous ? previous.seq + 1 : 0,
    previousDigest: previous ? previous.digest : ANALYST_DECISION_GENESIS_DIGEST,
  };
  const digest = await digestAnalystDecision(body);
  return { ...body, digest };
}

export type AnalystDecisionLogBreakReason = 'sequence' | 'link' | 'digest' | 'malformed';

export interface AnalystDecisionLogVerification {
  valid: boolean;
  checked: number;
  brokenAt?: number;
  reason?: AnalystDecisionLogBreakReason;
}

/** Verify sequence, links and digests from the genesis digest. */
export async function verifyAnalystDecisionLog(
  entries: readonly AnalystDecisionLogEntry[],
  genesisDigest = ANALYST_DECISION_GENESIS_DIGEST,
): Promise<AnalystDecisionLogVerification> {
  let previousDigest = genesisDigest;
  let expectedSeq = 0;
  for (const entry of entries) {
    if (!isSafeObject(entry) || typeof entry.digest !== 'string' || !HEX64.test(entry.digest)) {
      return { valid: false, checked: expectedSeq, brokenAt: expectedSeq, reason: 'malformed' };
    }
    if (entry.seq !== expectedSeq) return { valid: false, checked: expectedSeq, brokenAt: entry.seq, reason: 'sequence' };
    if (entry.previousDigest !== previousDigest) return { valid: false, checked: expectedSeq, brokenAt: entry.seq, reason: 'link' };
    const { digest, ...body } = entry;
    if ((await digestAnalystDecision(body)) !== digest) {
      return { valid: false, checked: expectedSeq, brokenAt: entry.seq, reason: 'digest' };
    }
    previousDigest = digest;
    expectedSeq += 1;
  }
  return { valid: true, checked: expectedSeq };
}
