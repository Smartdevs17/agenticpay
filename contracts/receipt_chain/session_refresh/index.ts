/**
 * Receipt-chain session refresh ledger with idempotent delivery (Issue #1726).
 *
 * Maintains a tamper-evident hash chain of session refresh receipts per session
 * family, guarantees strict idempotent rotation on network/worker retries, and
 * revokes compromised session families on unauthorized handle reuse.
 */

export type RefreshErrorCode =
  | 'INVALID_REQUEST'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_REVOKED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'HANDLE_REUSE_DETECTED'
  | 'INVALID_HANDLE';

export interface SessionFamilyRegistration {
  readonly sessionFamilyId: string;
  readonly subjectId: string;
  readonly initialHandle: string;
  readonly ttlMs?: number;
}

export interface SessionRefreshInput {
  readonly sessionFamilyId: string;
  readonly subjectId: string;
  readonly currentHandle: string;
  readonly idempotencyKey: string;
  readonly correlationId?: string;
  readonly ttlMs?: number;
}

export interface SessionRefreshReceipt {
  readonly receiptId: string;
  readonly sequence: number;
  readonly sessionFamilyId: string;
  readonly subjectId: string;
  readonly previousHandleDigest: string;
  readonly nextHandle: string;
  readonly nextHandleDigest: string;
  readonly idempotencyKey: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly previousReceiptHash: string;
  readonly receiptHash: string;
}

export interface SessionRefreshResult {
  readonly ok: boolean;
  readonly status: number;
  readonly code: string;
  readonly replayed: boolean;
  readonly receipt?: SessionRefreshReceipt;
  readonly error?: string;
}

export interface SessionRefreshTelemetryEvent {
  readonly event:
    | 'session_refresh.registered'
    | 'session_refresh.rotated'
    | 'session_refresh.replayed'
    | 'session_refresh.conflict'
    | 'session_refresh.reuse_revoked'
    | 'session_refresh.rejected';
  readonly timestampMs: number;
  readonly sessionFamilyId: string;
  readonly subjectId?: string;
  readonly receiptId?: string;
  readonly correlationId?: string;
  readonly detail?: Record<string, string | number | boolean>;
}

export interface SessionRefreshObservabilityHook {
  onEvent(event: SessionRefreshTelemetryEvent): void;
}

export interface SessionRefreshMetrics {
  readonly registeredFamilies: number;
  readonly rotations: number;
  readonly idempotentReplays: number;
  readonly idempotencyConflicts: number;
  readonly reuseRevocations: number;
  readonly rejections: number;
}

export interface SessionRefreshLedgerOptions {
  readonly now?: () => number;
  readonly defaultTtlMs?: number;
  readonly graceWindowMs?: number;
  readonly observability?: SessionRefreshObservabilityHook;
}

interface SessionFamilyState {
  readonly sessionFamilyId: string;
  readonly subjectId: string;
  currentHandleDigest: string;
  previousHandleDigest?: string;
  graceUntilMs: number;
  retiredHandleDigests: Set<string>;
  revoked: boolean;
  revocationReason?: string;
  receipts: SessionRefreshReceipt[];
}

interface IdempotencyEntry {
  readonly payloadDigest: string;
  readonly receipt: SessionRefreshReceipt;
}

const GENESIS_HASH = '0000000000000000';

export function computeDigest(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + ((i * 31) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function buildReceiptHash(fields: Omit<SessionRefreshReceipt, 'receiptHash'>): string {
  const canonical = [
    fields.receiptId,
    String(fields.sequence),
    fields.sessionFamilyId,
    fields.subjectId,
    fields.previousHandleDigest,
    fields.nextHandleDigest,
    fields.idempotencyKey,
    String(fields.issuedAtMs),
    String(fields.expiresAtMs),
    fields.previousReceiptHash,
  ].join('|');
  return computeDigest(canonical);
}

export class SessionRefreshReceiptLedger {
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private readonly graceWindowMs: number;
  private readonly observability?: SessionRefreshObservabilityHook;

  private readonly families = new Map<string, SessionFamilyState>();
  private readonly idempotencyStore = new Map<string, IdempotencyEntry>();

  private registeredFamilies = 0;
  private rotations = 0;
  private idempotentReplays = 0;
  private idempotencyConflicts = 0;
  private reuseRevocations = 0;
  private rejections = 0;

  constructor(options: SessionRefreshLedgerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.defaultTtlMs = options.defaultTtlMs ?? 3_600_000;
    this.graceWindowMs = options.graceWindowMs ?? 5_000;
    this.observability = options.observability;
  }

  private emit(event: SessionRefreshTelemetryEvent): void {
    this.observability?.onEvent(event);
  }

  registerFamily(registration: SessionFamilyRegistration): void {
    const familyId = registration.sessionFamilyId.trim();
    const subjectId = registration.subjectId.trim();
    const initialHandle = registration.initialHandle.trim();
    if (!familyId || !subjectId || !initialHandle) {
      throw new Error('sessionFamilyId, subjectId, and initialHandle are required');
    }

    this.families.set(familyId, {
      sessionFamilyId: familyId,
      subjectId,
      currentHandleDigest: computeDigest(initialHandle),
      graceUntilMs: 0,
      retiredHandleDigests: new Set<string>(),
      revoked: false,
      receipts: [],
    });
    this.registeredFamilies += 1;

    this.emit({
      event: 'session_refresh.registered',
      timestampMs: this.now(),
      sessionFamilyId: familyId,
      subjectId,
    });
  }

  refresh(input: SessionRefreshInput): SessionRefreshResult {
    const nowMs = this.now();
    const familyId = input.sessionFamilyId?.trim() ?? '';
    const subjectId = input.subjectId?.trim() ?? '';
    const currentHandle = input.currentHandle?.trim() ?? '';
    const idempotencyKey = input.idempotencyKey?.trim() ?? '';

    if (!familyId || !subjectId || !currentHandle || !idempotencyKey) {
      this.rejections += 1;
      return {
        ok: false,
        status: 400,
        code: 'INVALID_REQUEST',
        replayed: false,
        error: 'sessionFamilyId, subjectId, currentHandle, and idempotencyKey are required',
      };
    }

    const handleDigest = computeDigest(currentHandle);
    const payloadDigest = computeDigest(`${familyId}|${subjectId}|${handleDigest}`);
    const scopedIdemKey = `${familyId}::${idempotencyKey}`;

    const cached = this.idempotencyStore.get(scopedIdemKey);
    if (cached) {
      if (cached.payloadDigest !== payloadDigest) {
        this.idempotencyConflicts += 1;
        this.emit({
          event: 'session_refresh.conflict',
          timestampMs: nowMs,
          sessionFamilyId: familyId,
          subjectId,
          correlationId: input.correlationId,
        });
        return {
          ok: false,
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
          replayed: false,
          error: 'Idempotency key already bound to a different session refresh request',
        };
      }

      const family = this.families.get(familyId);
      if (family?.revoked) {
        this.rejections += 1;
        return {
          ok: false,
          status: 401,
          code: 'SESSION_REVOKED',
          replayed: false,
          error: `Session family ${familyId} has been revoked`,
        };
      }

      this.idempotentReplays += 1;
      this.emit({
        event: 'session_refresh.replayed',
        timestampMs: nowMs,
        sessionFamilyId: familyId,
        subjectId,
        receiptId: cached.receipt.receiptId,
        correlationId: input.correlationId,
      });
      return {
        ok: true,
        status: 200,
        code: 'REFRESH_REPLAYED',
        replayed: true,
        receipt: cached.receipt,
      };
    }

    const family = this.families.get(familyId);
    if (!family || family.subjectId !== subjectId) {
      this.rejections += 1;
      this.emit({
        event: 'session_refresh.rejected',
        timestampMs: nowMs,
        sessionFamilyId: familyId,
        subjectId,
        correlationId: input.correlationId,
        detail: { reason: 'session_not_found' },
      });
      return {
        ok: false,
        status: 401,
        code: 'SESSION_NOT_FOUND',
        replayed: false,
        error: 'Session family or subject not recognized',
      };
    }

    if (family.revoked) {
      this.rejections += 1;
      this.emit({
        event: 'session_refresh.rejected',
        timestampMs: nowMs,
        sessionFamilyId: familyId,
        subjectId,
        correlationId: input.correlationId,
        detail: { reason: 'session_revoked' },
      });
      return {
        ok: false,
        status: 401,
        code: 'SESSION_REVOKED',
        replayed: false,
        error: `Session family ${familyId} is revoked`,
      };
    }

    if (handleDigest !== family.currentHandleDigest) {
      const withinGrace =
        family.previousHandleDigest === handleDigest &&
        nowMs <= family.graceUntilMs &&
        family.receipts.length > 0;

      if (withinGrace) {
        const latest = family.receipts[family.receipts.length - 1]!;
        this.idempotencyStore.set(scopedIdemKey, {
          payloadDigest,
          receipt: latest,
        });
        this.idempotentReplays += 1;
        this.emit({
          event: 'session_refresh.replayed',
          timestampMs: nowMs,
          sessionFamilyId: familyId,
          subjectId,
          receiptId: latest.receiptId,
          correlationId: input.correlationId,
          detail: { graceWindow: true },
        });
        return {
          ok: true,
          status: 200,
          code: 'REFRESH_GRACE_REPLAY',
          replayed: true,
          receipt: latest,
        };
      }

      if (family.retiredHandleDigests.has(handleDigest)) {
        family.revoked = true;
        family.revocationReason = 'handle_reuse_detected';
        this.reuseRevocations += 1;
        this.emit({
          event: 'session_refresh.reuse_revoked',
          timestampMs: nowMs,
          sessionFamilyId: familyId,
          subjectId,
          correlationId: input.correlationId,
        });
        return {
          ok: false,
          status: 401,
          code: 'HANDLE_REUSE_DETECTED',
          replayed: false,
          error: 'Retired session handle reuse detected; session family revoked',
        };
      }

      this.rejections += 1;
      this.emit({
        event: 'session_refresh.rejected',
        timestampMs: nowMs,
        sessionFamilyId: familyId,
        subjectId,
        correlationId: input.correlationId,
        detail: { reason: 'invalid_handle' },
      });
      return {
        ok: false,
        status: 401,
        code: 'INVALID_HANDLE',
        replayed: false,
        error: 'Session refresh handle is invalid',
      };
    }

    const sequence = family.receipts.length + 1;
    const previousReceiptHash =
      family.receipts.length > 0
        ? family.receipts[family.receipts.length - 1]!.receiptHash
        : GENESIS_HASH;
    const receiptId = `sr_${familyId}_${String(sequence).padStart(4, '0')}`;
    const nextHandle = `ref_${familyId}_v${sequence}_${computeDigest(`${receiptId}|${idempotencyKey}|${nowMs}`).slice(0, 8)}`;
    const nextHandleDigest = computeDigest(nextHandle);
    const ttlMs = input.ttlMs && input.ttlMs > 0 ? input.ttlMs : this.defaultTtlMs;

    const unsignedReceipt: Omit<SessionRefreshReceipt, 'receiptHash'> = {
      receiptId,
      sequence,
      sessionFamilyId: familyId,
      subjectId,
      previousHandleDigest: handleDigest,
      nextHandle,
      nextHandleDigest,
      idempotencyKey,
      issuedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      previousReceiptHash,
    };

    const receipt: SessionRefreshReceipt = {
      ...unsignedReceipt,
      receiptHash: buildReceiptHash(unsignedReceipt),
    };

    family.retiredHandleDigests.add(handleDigest);
    family.previousHandleDigest = handleDigest;
    family.currentHandleDigest = nextHandleDigest;
    family.graceUntilMs = nowMs + this.graceWindowMs;
    family.receipts.push(receipt);

    this.idempotencyStore.set(scopedIdemKey, {
      payloadDigest,
      receipt,
    });
    this.rotations += 1;

    this.emit({
      event: 'session_refresh.rotated',
      timestampMs: nowMs,
      sessionFamilyId: familyId,
      subjectId,
      receiptId: receipt.receiptId,
      correlationId: input.correlationId,
      detail: { sequence },
    });

    return {
      ok: true,
      status: 200,
      code: 'REFRESH_ROTATED',
      replayed: false,
      receipt,
    };
  }

  verifyReceiptChain(sessionFamilyId: string): { valid: boolean; count: number; reason?: string } {
    const family = this.families.get(sessionFamilyId.trim());
    if (!family) {
      return { valid: false, count: 0, reason: 'session_family_not_found' };
    }

    let expectedPrev = GENESIS_HASH;
    for (let i = 0; i < family.receipts.length; i += 1) {
      const r = family.receipts[i]!;
      if (r.sequence !== i + 1) {
        return { valid: false, count: family.receipts.length, reason: `sequence_mismatch_at_${i}` };
      }
      if (r.previousReceiptHash !== expectedPrev) {
        return { valid: false, count: family.receipts.length, reason: `chain_break_at_${i}` };
      }
      const { receiptHash, ...unsigned } = r;
      if (buildReceiptHash(unsigned) !== receiptHash) {
        return { valid: false, count: family.receipts.length, reason: `digest_mismatch_at_${i}` };
      }
      expectedPrev = receiptHash;
    }

    return { valid: true, count: family.receipts.length };
  }

  isFamilyRevoked(sessionFamilyId: string): boolean {
    return this.families.get(sessionFamilyId.trim())?.revoked ?? false;
  }

  getReceipts(sessionFamilyId: string): readonly SessionRefreshReceipt[] {
    return [...(this.families.get(sessionFamilyId.trim())?.receipts ?? [])];
  }

  getMetrics(): SessionRefreshMetrics {
    return {
      registeredFamilies: this.registeredFamilies,
      rotations: this.rotations,
      idempotentReplays: this.idempotentReplays,
      idempotencyConflicts: this.idempotencyConflicts,
      reuseRevocations: this.reuseRevocations,
      rejections: this.rejections,
    };
  }
}
