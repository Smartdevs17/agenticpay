import { MandateAuditLog, type MandateAuditActor, type MandateAuditEntry } from './audit_log.js';

/**
 * Direct debit mandate state machine (#1835).
 *
 *   pending ──activate──▶ active ──cancel──▶ cancelled (terminal)
 *      │                   │  ▲
 *      │          suspend /  \ review   reinstate (operator only)
 *      │                 ▼    ▼  │
 *      └──cancel──▶   suspended / under_review ──cancel──▶ cancelled
 *
 * Debits are accepted only against an `active` mandate, in its currency, up to
 * its per-debit cap, and each debit id is processed once. Every decision,
 * accepted or not, is written to the hash-chained audit log.
 */

export type MandateStatus = 'pending' | 'active' | 'suspended' | 'under_review' | 'cancelled';

export interface DirectDebitMandate {
  id: string;
  /** Provider's reference; what payers see on their bank statement. */
  reference: string;
  merchantId: string;
  currency: string;
  maxAmountMinor: bigint;
  status: MandateStatus;
  createdAt: number;
  updatedAt: number;
  debitCount: number;
}

export type MandateTransition = 'activate' | 'cancel' | 'suspend' | 'review' | 'reinstate';

const TRANSITIONS: Record<MandateTransition, { from: readonly MandateStatus[]; to: MandateStatus; actors: readonly MandateAuditActor[] }> = {
  activate: { from: ['pending'], to: 'active', actors: ['provider'] },
  cancel: { from: ['pending', 'active', 'suspended', 'under_review'], to: 'cancelled', actors: ['provider', 'operator'] },
  suspend: { from: ['active', 'under_review'], to: 'suspended', actors: ['provider', 'system', 'operator'] },
  review: { from: ['active'], to: 'under_review', actors: ['system', 'operator'] },
  reinstate: { from: ['suspended', 'under_review'], to: 'active', actors: ['operator'] },
};

const TRANSITION_ACTION = {
  activate: 'mandate.activated',
  cancel: 'mandate.cancelled',
  suspend: 'mandate.suspended',
  review: 'mandate.under_review',
  reinstate: 'mandate.reinstated',
} as const;

export type MandateErrorCode =
  | 'INVALID_MANDATE'
  | 'MANDATE_EXISTS'
  | 'MANDATE_NOT_FOUND'
  | 'ILLEGAL_TRANSITION'
  | 'MANDATE_NOT_ACTIVE'
  | 'CURRENCY_MISMATCH'
  | 'AMOUNT_EXCEEDS_MANDATE'
  | 'INVALID_DEBIT';

export class MandateError extends Error {
  readonly code: MandateErrorCode;

  constructor(code: MandateErrorCode, message: string) {
    super(message);
    this.name = 'MandateError';
    this.code = code;
  }
}

export interface MandateMetrics {
  transitions: Record<string, number>;
  transitionsRejected: number;
  debitsAccepted: number;
  debitsRejected: Record<string, number>;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY = /^[A-Z]{3}$/;

export class MandateRegistry {
  readonly audit: MandateAuditLog;
  readonly metrics: MandateMetrics = { transitions: {}, transitionsRejected: 0, debitsAccepted: 0, debitsRejected: {} };
  private readonly mandates = new Map<string, DirectDebitMandate>();
  private readonly byReference = new Map<string, string>();
  private readonly debits = new Map<string, { mandateId: string; amountMinor: bigint }>();

  constructor(audit: MandateAuditLog = new MandateAuditLog()) {
    this.audit = audit;
  }

  get(id: string): DirectDebitMandate | undefined {
    const mandate = this.mandates.get(id);
    return mandate ? { ...mandate } : undefined;
  }

  getByReference(reference: string): DirectDebitMandate | undefined {
    const id = this.byReference.get(reference);
    return id ? this.get(id) : undefined;
  }

  create(input: { id: string; reference: string; merchantId: string; currency: string; maxAmountMinor: bigint }, at: number): DirectDebitMandate {
    if (
      !ID.test(input.id) || !ID.test(input.reference) || !ID.test(input.merchantId) ||
      !CURRENCY.test(input.currency) || typeof input.maxAmountMinor !== 'bigint' || input.maxAmountMinor <= 0n
    ) {
      throw new MandateError('INVALID_MANDATE', 'mandate id, reference, merchant, currency or cap is invalid');
    }
    if (this.mandates.has(input.id) || this.byReference.has(input.reference)) {
      throw new MandateError('MANDATE_EXISTS', `mandate ${input.id} already exists`);
    }
    const mandate: DirectDebitMandate = { ...input, status: 'pending', createdAt: at, updatedAt: at, debitCount: 0 };
    this.mandates.set(mandate.id, mandate);
    this.byReference.set(mandate.reference, mandate.id);
    this.audit.append({
      at,
      mandateId: mandate.id,
      action: 'mandate.created',
      actor: 'provider',
      detail: { merchantId: mandate.merchantId, currency: mandate.currency, maxAmountMinor: mandate.maxAmountMinor.toString() },
    });
    this.bump('created');
    return { ...mandate };
  }

  transition(
    id: string,
    transition: MandateTransition,
    actor: MandateAuditActor,
    at: number,
    detail: MandateAuditEntry['detail'] = {},
  ): DirectDebitMandate {
    const mandate = this.require(id);
    const rule = TRANSITIONS[transition];
    if (!rule.from.includes(mandate.status) || !rule.actors.includes(actor)) {
      this.metrics.transitionsRejected += 1;
      this.audit.append({
        at,
        mandateId: id,
        action: 'mandate.transition_rejected',
        actor,
        detail: { ...detail, transition, from: mandate.status },
      });
      throw new MandateError('ILLEGAL_TRANSITION', `${actor} cannot ${transition} a ${mandate.status} mandate`);
    }
    const from = mandate.status;
    mandate.status = rule.to;
    mandate.updatedAt = at;
    this.audit.append({ at, mandateId: id, action: TRANSITION_ACTION[transition], actor, detail: { ...detail, from } });
    this.bump(transition);
    return { ...mandate };
  }

  /**
   * Record a debit the provider is about to collect. Returns `duplicate` for a
   * debit id already accepted with the same mandate and amount (provider retry).
   */
  recordDebit(
    input: { debitId: string; mandateId: string; amountMinor: bigint; currency: string },
    at: number,
  ): { status: 'accepted' | 'duplicate'; mandate: DirectDebitMandate } {
    if (!ID.test(input.debitId) || typeof input.amountMinor !== 'bigint' || input.amountMinor <= 0n) {
      return this.rejectDebit(input, at, 'INVALID_DEBIT', 'debit id or amount is invalid');
    }
    const previous = this.debits.get(input.debitId);
    if (previous) {
      if (previous.mandateId === input.mandateId && previous.amountMinor === input.amountMinor) {
        return { status: 'duplicate', mandate: this.require(input.mandateId) };
      }
      return this.rejectDebit(input, at, 'INVALID_DEBIT', 'debit id was already used for a different debit');
    }
    const mandate = this.require(input.mandateId);
    if (mandate.status !== 'active') {
      return this.rejectDebit(input, at, 'MANDATE_NOT_ACTIVE', `mandate is ${mandate.status}`);
    }
    if (input.currency !== mandate.currency) return this.rejectDebit(input, at, 'CURRENCY_MISMATCH', 'currency differs from mandate');
    if (input.amountMinor > mandate.maxAmountMinor) {
      return this.rejectDebit(input, at, 'AMOUNT_EXCEEDS_MANDATE', 'amount exceeds the mandate cap');
    }
    this.debits.set(input.debitId, { mandateId: mandate.id, amountMinor: input.amountMinor });
    mandate.debitCount += 1;
    mandate.updatedAt = at;
    this.metrics.debitsAccepted += 1;
    this.audit.append({
      at,
      mandateId: mandate.id,
      action: 'debit.accepted',
      actor: 'provider',
      detail: { debitId: input.debitId, amountMinor: input.amountMinor.toString(), currency: input.currency },
    });
    return { status: 'accepted', mandate: { ...mandate } };
  }

  private rejectDebit(
    input: { debitId: string; mandateId: string; amountMinor: bigint; currency: string },
    at: number,
    code: MandateErrorCode,
    message: string,
  ): never {
    this.metrics.debitsRejected[code] = (this.metrics.debitsRejected[code] ?? 0) + 1;
    if (this.mandates.has(input.mandateId)) {
      this.audit.append({
        at,
        mandateId: input.mandateId,
        action: 'debit.rejected',
        actor: 'provider',
        detail: {
          debitId: String(input.debitId).slice(0, 128),
          amountMinor: typeof input.amountMinor === 'bigint' ? input.amountMinor.toString() : 'invalid',
          currency: String(input.currency).slice(0, 8),
          code,
        },
      });
    }
    throw new MandateError(code, message);
  }

  private require(id: string): DirectDebitMandate {
    const mandate = this.mandates.get(id);
    if (!mandate) throw new MandateError('MANDATE_NOT_FOUND', `mandate ${id} not found`);
    return mandate;
  }

  private bump(name: string): void {
    this.metrics.transitions[name] = (this.metrics.transitions[name] ?? 0) + 1;
  }
}
