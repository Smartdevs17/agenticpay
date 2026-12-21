import { randomUUID } from 'node:crypto';
import { AppError } from '../middleware/errorHandler.js';
import { auditService } from './auditService.js';

export type EscrowStatus = 'pending' | 'funded' | 'disputed' | 'released' | 'refunded' | 'expired';

export type EscrowAction =
  | 'create'
  | 'fund'
  | 'direct_release'
  | 'raise_dispute'
  | 'resolve_dispute'
  | 'appeal_dispute'
  | 'timeout_release'
  | 'expire';

export type EscrowGuardErrorCode =
  | 'ESCROW_INVALID_TRANSITION'
  | 'ESCROW_TERMINAL_STATE'
  | 'ESCROW_INVALID_PARTIES'
  | 'ESCROW_EMPTY_VALUE'
  | 'ESCROW_INVALID_AMOUNT'
  | 'ESCROW_INVALID_DEADLINE'
  | 'ESCROW_UNAUTHORIZED_ACTOR'
  | 'ESCROW_UNAUTHORIZED_APPROVER'
  | 'ESCROW_DUPLICATE_APPROVER'
  | 'ESCROW_INSUFFICIENT_QUORUM'
  | 'ESCROW_INVALID_SPLIT'
  | 'ESCROW_DEADLINE_NOT_REACHED'
  | 'ESCROW_APPEAL_DEADLINE_PASSED'
  | 'ESCROW_ALREADY_APPEALED'
  | 'ESCROW_INVALID_APPEAL_TARGET';

export interface EscrowRelease {
  type: 'release_to_freelancer' | 'refund_to_client' | 'split';
  freelancerPercent?: number;
  clientPercent?: number;
  approvedBy: string[];
}

export interface EscrowTransitionRecord {
  from: EscrowStatus | null;
  to: EscrowStatus;
  action: EscrowAction;
  actor: string;
  at: number;
  details?: Record<string, unknown>;
}

export interface EscrowRecord {
  id: string;
  projectId: string;
  clientAddress: string;
  freelancerAddress: string;
  arbitratorAddresses: string[];
  amount: string;
  asset: string;
  network: string;
  status: EscrowStatus;
  createdAt: number;
  fundedAt?: number;
  disputedAt?: number;
  appealedAt?: number;
  releasedAt?: number;
  expiredAt?: number;
  txHash?: string;
  deadline: number;
  release?: EscrowRelease;
  appealDeadline?: number;
  appealTarget?: string;
  signatures: string[];
  transitions: EscrowTransitionRecord[];
}

export interface CreateEscrowParams {
  projectId: string;
  clientAddress: string;
  freelancerAddress: string;
  arbitratorAddresses: string[];
  amount: string;
  asset: string;
  network: string;
  deadline: number;
}

export type EscrowTransitionEvent =
  | { type: 'fund'; txHash: string }
  | { type: 'direct_release'; approvedBy: string }
  | { type: 'raise_dispute'; raisedBy: string }
  | { type: 'resolve_dispute'; release: EscrowRelease }
  | { type: 'appeal_dispute'; appealTargetAddress: string }
  | { type: 'timeout_release' }
  | { type: 'expire' };

export interface EscrowTransitionLog {
  escrowId: string;
  from: EscrowStatus | null;
  to: EscrowStatus;
  action: EscrowAction;
  actor: string;
  at: number;
}

export interface EscrowGuardRejectionLog {
  escrowId: string;
  from: EscrowStatus;
  action: EscrowAction;
  code: EscrowGuardErrorCode;
  reason: string;
  at: number;
}

export interface EscrowServiceOptions {
  now?: () => number;
  onTransition?: (event: EscrowTransitionLog) => void;
  onGuardRejected?: (event: EscrowGuardRejectionLog) => void;
}

export interface EscrowTransitionOutcome {
  from: EscrowStatus;
  to: EscrowStatus;
  action: EscrowAction;
  actor: string;
  newAppealDeadline?: number;
  release?: EscrowRelease;
  txHash?: string;
  appealTarget?: string;
  auditAction: string;
  auditDetails: Record<string, unknown>;
}

const APPEAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const APPEAL_EXTENSION_MS = 14 * 24 * 60 * 60 * 1000;
const POSITIVE_DECIMAL_PATTERN = /^\d+(?:\.\d+)?$/;

/** Terminal states permit no further transitions. Mirrors `contracts/escrow/src/lib.rs`. */
export const ESCROW_TERMINAL_STATES: ReadonlySet<EscrowStatus> = new Set<EscrowStatus>([
  'released',
  'refunded',
  'expired',
]);

/** Explicit state transition matrix. Mirrors `EscrowState::allowed_targets` in Rust. */
export const ALLOWED_ESCROW_TRANSITIONS: Readonly<Record<EscrowStatus, readonly EscrowStatus[]>> = {
  pending: ['funded', 'expired'],
  funded: ['disputed', 'released', 'expired'],
  disputed: ['disputed', 'released', 'refunded'],
  released: [],
  refunded: [],
  expired: [],
};

/** Operational error thrown when an escrow transition guard rejects an action. */
export class EscrowTransitionError extends AppError {
  override readonly code: EscrowGuardErrorCode;

  constructor(
    code: EscrowGuardErrorCode,
    message: string,
    statusCode = 409,
    details?: Record<string, unknown>
  ) {
    super(statusCode, message, code, details);
    this.name = 'EscrowTransitionError';
    this.code = code;
    // Restore prototype chain even when a runtime resolves stale ES5 errorHandler.js.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function canTransitionEscrow(from: EscrowStatus, to: EscrowStatus): boolean {
  return ALLOWED_ESCROW_TRANSITIONS[from].includes(to);
}

/**
 * Computes the 2/3 supermajority quorum required for `arbitratorCount`.
 * Fails closed when `arbitratorCount < 1`.
 */
export function calculateRequiredQuorum(arbitratorCount: number): number {
  if (!Number.isInteger(arbitratorCount) || arbitratorCount < 1) {
    throw new EscrowTransitionError(
      'ESCROW_INVALID_PARTIES',
      'Escrow must have at least one arbitrator',
      400,
      { arbitratorCount }
    );
  }
  return Math.ceil((arbitratorCount * 2) / 3);
}

function isBlank(value: string): boolean {
  return typeof value !== 'string' || value.trim().length === 0;
}

function normalizeNonBlank(value: string, field: string): string {
  if (isBlank(value)) {
    throw new EscrowTransitionError(
      'ESCROW_EMPTY_VALUE',
      `${field} must be a non-empty string`,
      400,
      { field }
    );
  }
  return value.trim();
}

function isPositiveAmount(amount: string): boolean {
  if (isBlank(amount)) return false;
  const trimmed = amount.trim();
  if (!POSITIVE_DECIMAL_PATTERN.test(trimmed)) return false;
  // Reject zero values like "0" or "0.00" without losing precision on large integers.
  return /[1-9]/.test(trimmed);
}

function assertAllowedState(
  from: EscrowStatus,
  action: EscrowAction,
  allowed: readonly EscrowStatus[]
): void {
  if (ESCROW_TERMINAL_STATES.has(from)) {
    throw new EscrowTransitionError(
      'ESCROW_TERMINAL_STATE',
      `Escrow is in terminal state '${from}' and cannot execute '${action}'`,
      409,
      { from, action }
    );
  }
  if (!allowed.includes(from)) {
    throw new EscrowTransitionError(
      'ESCROW_INVALID_TRANSITION',
      `Cannot execute '${action}' from state '${from}'`,
      409,
      { from, action, allowed }
    );
  }
}

function cloneEscrow(escrow: EscrowRecord): EscrowRecord {
  return {
    ...escrow,
    arbitratorAddresses: [...escrow.arbitratorAddresses],
    signatures: [...escrow.signatures],
    transitions: escrow.transitions.map(entry => ({
      ...entry,
      details: entry.details ? { ...entry.details } : undefined,
    })),
    release: escrow.release
      ? {
          ...escrow.release,
          approvedBy: [...escrow.release.approvedBy],
        }
      : undefined,
  };
}

/** Validates creation inputs and returns a normalized copy. */
export function validateEscrowCreation(
  params: CreateEscrowParams,
  now = Date.now()
): CreateEscrowParams {
  const projectId = normalizeNonBlank(params.projectId, 'projectId');
  const clientAddress = normalizeNonBlank(params.clientAddress, 'clientAddress');
  const freelancerAddress = normalizeNonBlank(params.freelancerAddress, 'freelancerAddress');
  const asset = normalizeNonBlank(params.asset, 'asset');
  const network = normalizeNonBlank(params.network, 'network');

  if (clientAddress === freelancerAddress) {
    throw new EscrowTransitionError(
      'ESCROW_INVALID_PARTIES',
      'clientAddress and freelancerAddress must be distinct',
      400,
      { clientAddress, freelancerAddress }
    );
  }

  if (!isPositiveAmount(params.amount)) {
    throw new EscrowTransitionError(
      'ESCROW_INVALID_AMOUNT',
      'amount must be a positive decimal string',
      400,
      { amount: params.amount }
    );
  }

  if (!Number.isFinite(params.deadline) || params.deadline <= now) {
    throw new EscrowTransitionError(
      'ESCROW_INVALID_DEADLINE',
      'deadline must be a finite timestamp strictly in the future',
      400,
      { deadline: params.deadline, now }
    );
  }

  if (!Array.isArray(params.arbitratorAddresses) || params.arbitratorAddresses.length === 0) {
    throw new EscrowTransitionError(
      'ESCROW_INVALID_PARTIES',
      'arbitratorAddresses must contain at least one arbitrator',
      400
    );
  }

  const seen = new Set<string>();
  const arbitratorAddresses: string[] = [];
  for (const rawArbitrator of params.arbitratorAddresses) {
    const arbitrator = normalizeNonBlank(rawArbitrator, 'arbitratorAddresses[]');
    if (arbitrator === clientAddress || arbitrator === freelancerAddress) {
      throw new EscrowTransitionError(
        'ESCROW_INVALID_PARTIES',
        'Arbitrator cannot be the client or freelancer',
        400,
        { arbitrator }
      );
    }
    if (seen.has(arbitrator)) {
      throw new EscrowTransitionError(
        'ESCROW_DUPLICATE_APPROVER',
        `Duplicate arbitrator address '${arbitrator}'`,
        400,
        { arbitrator }
      );
    }
    seen.add(arbitrator);
    arbitratorAddresses.push(arbitrator);
  }

  return {
    projectId,
    clientAddress,
    freelancerAddress,
    arbitratorAddresses,
    amount: params.amount.trim(),
    asset,
    network,
    deadline: params.deadline,
  };
}

/** Guard for `pending -> funded`. */
export function guardFundEscrow(escrow: EscrowRecord, txHash: string): EscrowTransitionOutcome {
  assertAllowedState(escrow.status, 'fund', ['pending']);
  const normalizedTxHash = normalizeNonBlank(txHash, 'txHash');

  return {
    from: escrow.status,
    to: 'funded',
    action: 'fund',
    actor: escrow.clientAddress,
    txHash: normalizedTxHash,
    auditAction: 'escrow.funded',
    auditDetails: { txHash: normalizedTxHash },
  };
}

/** Guard for `funded -> released` initiated directly by the client. */
export function guardDirectRelease(
  escrow: EscrowRecord,
  approvedBy: string
): EscrowTransitionOutcome {
  assertAllowedState(escrow.status, 'direct_release', ['funded']);
  const actor = normalizeNonBlank(approvedBy, 'approvedBy');

  if (actor !== escrow.clientAddress) {
    throw new EscrowTransitionError(
      'ESCROW_UNAUTHORIZED_ACTOR',
      'Only the escrow client may directly release funds',
      403,
      { actor, expected: escrow.clientAddress }
    );
  }

  const release: EscrowRelease = {
    type: 'release_to_freelancer',
    approvedBy: [actor],
  };

  return {
    from: escrow.status,
    to: 'released',
    action: 'direct_release',
    actor,
    release,
    auditAction: 'escrow.released',
    auditDetails: { releaseType: release.type, approvedBy: release.approvedBy },
  };
}

/** Guard for `funded -> disputed`. Only client or freelancer may raise a dispute. */
export function guardRaiseDispute(
  escrow: EscrowRecord,
  raisedBy: string,
  now: number
): EscrowTransitionOutcome {
  assertAllowedState(escrow.status, 'raise_dispute', ['funded']);
  const actor = normalizeNonBlank(raisedBy, 'raisedBy');

  if (actor !== escrow.clientAddress && actor !== escrow.freelancerAddress) {
    throw new EscrowTransitionError(
      'ESCROW_UNAUTHORIZED_ACTOR',
      'Only the client or freelancer may raise a dispute',
      403,
      { actor }
    );
  }

  return {
    from: escrow.status,
    to: 'disputed',
    action: 'raise_dispute',
    actor,
    newAppealDeadline: now + APPEAL_WINDOW_MS,
    auditAction: 'escrow.disputed',
    auditDetails: { raisedBy: actor },
  };
}

/**
 * Guard for `disputed -> released | refunded`.
 *
 * Enforces unique, authorized arbitrator quorum (`ceil(2 * N / 3)`) and exact
 * split percentage validation (`freelancerPercent + clientPercent === 100`).
 */
export function guardResolveDispute(
  escrow: EscrowRecord,
  release: EscrowRelease
): EscrowTransitionOutcome {
  assertAllowedState(escrow.status, 'resolve_dispute', ['disputed']);

  if (release.type === 'split') {
    const freelancerPercent = release.freelancerPercent;
    const clientPercent = release.clientPercent;
    if (
      typeof freelancerPercent !== 'number' ||
      typeof clientPercent !== 'number' ||
      !Number.isFinite(freelancerPercent) ||
      !Number.isFinite(clientPercent) ||
      freelancerPercent < 0 ||
      freelancerPercent > 100 ||
      clientPercent < 0 ||
      clientPercent > 100 ||
      freelancerPercent + clientPercent !== 100
    ) {
      throw new EscrowTransitionError(
        'ESCROW_INVALID_SPLIT',
        'Split release requires finite freelancerPercent and clientPercent in [0, 100] summing to 100',
        400,
        { freelancerPercent, clientPercent }
      );
    }
  }

  const requiredSigs = calculateRequiredQuorum(escrow.arbitratorAddresses.length);
  const authorized = new Set(escrow.arbitratorAddresses);
  const seen = new Set<string>();
  const normalizedApprovers: string[] = [];

  if (!Array.isArray(release.approvedBy)) {
    throw new EscrowTransitionError(
      'ESCROW_EMPTY_VALUE',
      'approvedBy must be an array of arbitrator addresses',
      400
    );
  }

  for (const rawApprover of release.approvedBy) {
    const approver = normalizeNonBlank(rawApprover, 'approvedBy[]');
    if (!authorized.has(approver)) {
      throw new EscrowTransitionError(
        'ESCROW_UNAUTHORIZED_APPROVER',
        `Approver '${approver}' is not in the active arbitrator set`,
        403,
        { approver }
      );
    }
    if (seen.has(approver)) {
      throw new EscrowTransitionError(
        'ESCROW_DUPLICATE_APPROVER',
        `Duplicate arbitrator approval from '${approver}'`,
        400,
        { approver }
      );
    }
    seen.add(approver);
    normalizedApprovers.push(approver);
  }

  if (normalizedApprovers.length < requiredSigs) {
    throw new EscrowTransitionError(
      'ESCROW_INSUFFICIENT_QUORUM',
      `Need ${requiredSigs} unique arbitrator signatures, got ${normalizedApprovers.length}`,
      403,
      { required: requiredSigs, provided: normalizedApprovers.length }
    );
  }

  const normalizedRelease: EscrowRelease = {
    type: release.type,
    ...(release.type === 'split'
      ? {
          freelancerPercent: release.freelancerPercent,
          clientPercent: release.clientPercent,
        }
      : {}),
    approvedBy: normalizedApprovers,
  };

  const to: EscrowStatus = release.type === 'refund_to_client' ? 'refunded' : 'released';

  return {
    from: escrow.status,
    to,
    action: 'resolve_dispute',
    actor: normalizedApprovers.join(','),
    release: normalizedRelease,
    auditAction: 'escrow.resolved',
    auditDetails: {
      releaseType: normalizedRelease.type,
      approvedBy: normalizedRelease.approvedBy,
      ...(normalizedRelease.type === 'split'
        ? {
            freelancerPercent: normalizedRelease.freelancerPercent,
            clientPercent: normalizedRelease.clientPercent,
          }
        : {}),
    },
  };
}

/** Guard for `disputed -> disputed` (single-use appeal escalation). */
export function guardAppealDispute(
  escrow: EscrowRecord,
  appealTargetAddress: string,
  now: number
): EscrowTransitionOutcome {
  assertAllowedState(escrow.status, 'appeal_dispute', ['disputed']);

  if (escrow.appealTarget) {
    throw new EscrowTransitionError(
      'ESCROW_ALREADY_APPEALED',
      'Dispute has already been appealed once',
      409,
      { appealTarget: escrow.appealTarget }
    );
  }

  if (isBlank(appealTargetAddress)) {
    throw new EscrowTransitionError(
      'ESCROW_INVALID_APPEAL_TARGET',
      'appealTargetAddress must be a non-empty string',
      400
    );
  }

  const target = appealTargetAddress.trim();
  if (target === escrow.clientAddress || target === escrow.freelancerAddress) {
    throw new EscrowTransitionError(
      'ESCROW_INVALID_APPEAL_TARGET',
      'Appeal target cannot be the client or freelancer',
      400,
      { appealTarget: target }
    );
  }

  if (typeof escrow.appealDeadline === 'number' && now > escrow.appealDeadline) {
    throw new EscrowTransitionError(
      'ESCROW_APPEAL_DEADLINE_PASSED',
      'Appeal deadline has passed',
      409,
      { now, appealDeadline: escrow.appealDeadline }
    );
  }

  return {
    from: escrow.status,
    to: 'disputed',
    action: 'appeal_dispute',
    actor: target,
    appealTarget: target,
    newAppealDeadline: now + APPEAL_EXTENSION_MS,
    auditAction: 'escrow.appealed',
    auditDetails: { appealTarget: target },
  };
}

/** Guard for `disputed -> released` after the escrow deadline elapses. */
export function guardTimeoutRelease(
  escrow: EscrowRecord,
  now: number
): EscrowTransitionOutcome {
  assertAllowedState(escrow.status, 'timeout_release', ['disputed']);

  if (now < escrow.deadline) {
    throw new EscrowTransitionError(
      'ESCROW_DEADLINE_NOT_REACHED',
      'Escrow deadline has not been reached for timeout release',
      409,
      { now, deadline: escrow.deadline }
    );
  }

  const release: EscrowRelease = {
    type: 'release_to_freelancer',
    approvedBy: ['system_timeout'],
  };

  return {
    from: escrow.status,
    to: 'released',
    action: 'timeout_release',
    actor: 'system_timeout',
    release,
    auditAction: 'escrow.timeout_release',
    auditDetails: { reason: 'arbitrator_timeout' },
  };
}

/** Guard for `pending | funded -> expired` once the escrow deadline has elapsed. */
export function guardExpireEscrow(
  escrow: EscrowRecord,
  now: number
): EscrowTransitionOutcome {
  assertAllowedState(escrow.status, 'expire', ['pending', 'funded']);

  if (now < escrow.deadline) {
    throw new EscrowTransitionError(
      'ESCROW_DEADLINE_NOT_REACHED',
      'Escrow deadline has not been reached for expiration',
      409,
      { now, deadline: escrow.deadline }
    );
  }

  return {
    from: escrow.status,
    to: 'expired',
    action: 'expire',
    actor: 'system_expiry',
    auditAction: 'escrow.expired',
    auditDetails: { deadline: escrow.deadline },
  };
}

export class EscrowService {
  private readonly escrows = new Map<string, EscrowRecord>();
  private readonly now: () => number;
  private readonly onTransition?: (event: EscrowTransitionLog) => void;
  private readonly onGuardRejected?: (event: EscrowGuardRejectionLog) => void;

  constructor(options: EscrowServiceOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.onTransition = options.onTransition;
    this.onGuardRejected = options.onGuardRejected;
  }

  async createEscrow(params: CreateEscrowParams): Promise<EscrowRecord> {
    const at = this.now();
    const normalized = validateEscrowCreation(params, at);

    const escrow: EscrowRecord = {
      id: randomUUID(),
      ...normalized,
      status: 'pending',
      createdAt: at,
      signatures: [],
      transitions: [
        {
          from: null,
          to: 'pending',
          action: 'create',
          actor: normalized.clientAddress,
          at,
          details: { projectId: normalized.projectId },
        },
      ],
    };

    this.escrows.set(escrow.id, escrow);

    this.onTransition?.({
      escrowId: escrow.id,
      from: null,
      to: 'pending',
      action: 'create',
      actor: normalized.clientAddress,
      at,
    });

    await auditService.logAction({
      action: 'escrow.created',
      resource: 'escrow',
      resourceId: escrow.id,
      outcome: 'success',
      afterState: { status: escrow.status },
      details: {
        projectId: normalized.projectId,
        amount: normalized.amount,
        asset: normalized.asset,
      },
    });

    return cloneEscrow(escrow);
  }

  async transition(
    escrowId: string,
    event: EscrowTransitionEvent
  ): Promise<EscrowRecord | null> {
    switch (event.type) {
      case 'fund':
        return this.fundEscrow(escrowId, event.txHash);
      case 'direct_release':
        return this.releaseEscrow(escrowId, event.approvedBy);
      case 'raise_dispute':
        return this.raiseDispute(escrowId, event.raisedBy);
      case 'resolve_dispute':
        return this.resolveDispute(escrowId, event.release);
      case 'appeal_dispute':
        return this.appealDispute(escrowId, event.appealTargetAddress);
      case 'timeout_release':
        return this.timeoutRelease(escrowId);
      case 'expire':
        return this.expireEscrow(escrowId);
    }
  }

  private async applyTransition(
    escrowId: string,
    action: EscrowAction,
    guard: (escrow: EscrowRecord, now: number) => EscrowTransitionOutcome
  ): Promise<EscrowRecord | null> {
    const escrow = this.escrows.get(escrowId);
    if (!escrow) return null;

    const at = this.now();
    let outcome: EscrowTransitionOutcome;

    try {
      outcome = guard(escrow, at);
    } catch (err) {
      if (err instanceof EscrowTransitionError) {
        this.onGuardRejected?.({
          escrowId: escrow.id,
          from: escrow.status,
          action,
          code: err.code,
          reason: err.message,
          at,
        });

        await auditService.logAction({
          action: 'escrow.transition_rejected',
          resource: 'escrow',
          resourceId: escrow.id,
          outcome: 'failure',
          beforeState: { status: escrow.status },
          details: { code: err.code, action, reason: err.message },
        });
      }
      throw err;
    }

    if (!canTransitionEscrow(outcome.from, outcome.to)) {
      throw new EscrowTransitionError(
        'ESCROW_INVALID_TRANSITION',
        `Transition '${outcome.from}' -> '${outcome.to}' is not permitted`,
        409,
        { from: outcome.from, to: outcome.to, action }
      );
    }

    const beforeStatus = escrow.status;
    escrow.status = outcome.to;

    if (outcome.action === 'fund') {
      escrow.fundedAt = at;
      escrow.txHash = outcome.txHash;
    } else if (outcome.action === 'raise_dispute') {
      escrow.disputedAt = at;
      escrow.appealDeadline = outcome.newAppealDeadline;
    } else if (outcome.action === 'appeal_dispute') {
      escrow.appealedAt = at;
      escrow.appealTarget = outcome.appealTarget;
      escrow.appealDeadline = outcome.newAppealDeadline;
      if (outcome.appealTarget) {
        escrow.arbitratorAddresses = [outcome.appealTarget];
      }
    } else if (
      outcome.action === 'direct_release' ||
      outcome.action === 'resolve_dispute' ||
      outcome.action === 'timeout_release'
    ) {
      escrow.release = outcome.release;
      escrow.releasedAt = at;
    } else if (outcome.action === 'expire') {
      escrow.expiredAt = at;
    }

    escrow.transitions.push({
      from: outcome.from,
      to: outcome.to,
      action: outcome.action,
      actor: outcome.actor,
      at,
      details: outcome.auditDetails,
    });

    this.escrows.set(escrow.id, escrow);

    this.onTransition?.({
      escrowId: escrow.id,
      from: outcome.from,
      to: outcome.to,
      action: outcome.action,
      actor: outcome.actor,
      at,
    });

    await auditService.logAction({
      action: outcome.auditAction,
      resource: 'escrow',
      resourceId: escrow.id,
      outcome: 'success',
      beforeState: { status: beforeStatus },
      afterState: { status: escrow.status },
      details: outcome.auditDetails,
    });

    return cloneEscrow(escrow);
  }

  async fundEscrow(escrowId: string, txHash: string): Promise<EscrowRecord | null> {
    return this.applyTransition(escrowId, 'fund', escrow => guardFundEscrow(escrow, txHash));
  }

  async releaseEscrow(escrowId: string, approvedBy: string): Promise<EscrowRecord | null> {
    return this.applyTransition(escrowId, 'direct_release', escrow =>
      guardDirectRelease(escrow, approvedBy)
    );
  }

  async raiseDispute(escrowId: string, raisedBy: string): Promise<EscrowRecord | null> {
    return this.applyTransition(escrowId, 'raise_dispute', (escrow, now) =>
      guardRaiseDispute(escrow, raisedBy, now)
    );
  }

  async resolveDispute(escrowId: string, release: EscrowRelease): Promise<EscrowRecord | null> {
    return this.applyTransition(escrowId, 'resolve_dispute', escrow =>
      guardResolveDispute(escrow, release)
    );
  }

  async appealDispute(escrowId: string, appealTargetAddress: string): Promise<EscrowRecord | null> {
    return this.applyTransition(escrowId, 'appeal_dispute', (escrow, now) =>
      guardAppealDispute(escrow, appealTargetAddress, now)
    );
  }

  async timeoutRelease(escrowId: string): Promise<EscrowRecord | null> {
    return this.applyTransition(escrowId, 'timeout_release', (escrow, now) =>
      guardTimeoutRelease(escrow, now)
    );
  }

  async expireEscrow(escrowId: string): Promise<EscrowRecord | null> {
    return this.applyTransition(escrowId, 'expire', (escrow, now) =>
      guardExpireEscrow(escrow, now)
    );
  }

  async getEscrow(escrowId: string): Promise<EscrowRecord | undefined> {
    const escrow = this.escrows.get(escrowId);
    return escrow ? cloneEscrow(escrow) : undefined;
  }

  async listEscrows(status?: EscrowStatus): Promise<EscrowRecord[]> {
    const all = Array.from(this.escrows.values());
    const filtered = status ? all.filter(e => e.status === status) : all;
    return filtered.map(cloneEscrow);
  }
}

export const escrowService = new EscrowService();
