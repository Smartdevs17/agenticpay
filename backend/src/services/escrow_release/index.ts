/**
 * Escrow release with jurisdictional routing (#1734).
 *
 * Releasing a funded escrow pays the payee, and how that payment may be made
 * depends on where the payee is. A routing policy maps each jurisdiction
 * (ISO 3166-2 subdivision, ISO 3166-1 country, or the `*` default) to:
 *
 *   rails             payout rails in preference order (e.g. ach, then swift)
 *   holdSeconds       minimum time between funding and release
 *   reviewAboveMinor  amounts above this need `approvalsRequired` distinct approvers
 *   withholdingBps    tax withheld from the payout, in basis points
 *   assets            assets that may be paid out there (all when omitted)
 *   blocked           no payouts at all (sanctions, licensing)
 *
 * The most specific rule wins: `US-CA`, then `US`, then `*`. A blocked rule
 * is final; it never falls through to the default. A jurisdiction with no rule
 * and no default is blocked as well, so routing fails closed.
 *
 * `release` returns one decision: `released`, `held` (try again after
 * `releasableAt`), `review_required`, `blocked`, or `failed`. On `failed`,
 * `retryable` says whether the same `releaseId` may be submitted again.
 *
 * Rails fail over only when the rail says the payment was not sent
 * (`RailError` with `outcome: 'not_sent'`). If the outcome is unknown (a
 * timeout, any other error) the release is pinned to that rail, and a retry
 * goes back to it with the same idempotency key, so one escrow can never be
 * paid twice over two rails.
 *
 * `releaseId` is the idempotency key: resubmitting a settled release returns
 * the stored decision, and reusing it for a different escrow or payee is a
 * `RELEASE_CONFLICT`. Every decision is emitted through
 * `backend/src/events/escrow_release.ts`.
 */
import {
  createEscrowReleaseEvents,
  type EscrowReleaseEvent,
  type EscrowReleaseEvents,
} from '../../events/escrow_release.js';
import type { EscrowStatus } from '../escrow.js';

export const MAX_WITHHOLDING_BPS = 10_000;
const JURISDICTION = /^[A-Z]{2}(-[A-Z0-9]{1,3})?$/;
const RULE_KEY = /^([A-Z]{2}(-[A-Z0-9]{1,3})?|\*)$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RAIL = /^[a-z][a-z0-9_-]{0,31}$/;
const ASSET = /^[A-Za-z0-9:._-]{1,64}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,37})$/;
const REASON_MAX = 200;

export type EscrowReleaseErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_POLICY'
  | 'ESCROW_NOT_FOUND'
  | 'ESCROW_NOT_RELEASABLE'
  | 'RELEASE_CONFLICT'
  | 'RELEASE_IN_PROGRESS';

export class EscrowReleaseError extends Error {
  readonly code: EscrowReleaseErrorCode;

  constructor(code: EscrowReleaseErrorCode, message: string) {
    super(message);
    this.name = 'EscrowReleaseError';
    this.code = code;
  }
}

export const ESCROW_RELEASE_HTTP_STATUS: Record<EscrowReleaseErrorCode, number> = {
  INVALID_INPUT: 400,
  INVALID_POLICY: 500,
  ESCROW_NOT_FOUND: 404,
  ESCROW_NOT_RELEASABLE: 409,
  RELEASE_CONFLICT: 409,
  RELEASE_IN_PROGRESS: 409,
};

function fail(code: EscrowReleaseErrorCode, message: string): never {
  throw new EscrowReleaseError(code, message);
}

// ---------------------------------------------------------------------------
// Routing policy
// ---------------------------------------------------------------------------

export interface JurisdictionRule {
  /** `US-CA`, `US` or `*`. */
  jurisdiction: string;
  rails: string[];
  holdSeconds: number;
  withholdingBps: number;
  reviewAboveMinor?: string;
  approvalsRequired: number;
  assets?: string[];
  blocked: boolean;
}

export interface JurisdictionRoutingPolicy {
  rules: ReadonlyMap<string, JurisdictionRule>;
}

export function parseJurisdictionRoutingPolicy(input: unknown): JurisdictionRoutingPolicy {
  if (!Array.isArray(input) || input.length === 0) fail('INVALID_POLICY', 'routing policy needs at least one rule');
  const rules = new Map<string, JurisdictionRule>();
  for (const raw of input) {
    if (typeof raw !== 'object' || raw === null) fail('INVALID_POLICY', 'rule must be an object');
    const r = raw as Record<string, unknown>;
    const key = r.jurisdiction;
    if (typeof key !== 'string' || !RULE_KEY.test(key)) fail('INVALID_POLICY', `jurisdiction ${String(key)} is invalid`);
    if (rules.has(key)) fail('INVALID_POLICY', `jurisdiction ${key} has two rules`);
    const blocked = r.blocked === true;
    const rails = r.rails ?? [];
    if (!Array.isArray(rails) || rails.some((rail) => typeof rail !== 'string' || !RAIL.test(rail)) || new Set(rails).size !== rails.length) {
      fail('INVALID_POLICY', `${key}: rails must be unique rail ids`);
    }
    if (!blocked && rails.length === 0) fail('INVALID_POLICY', `${key}: an open jurisdiction needs at least one rail`);
    const holdSeconds = r.holdSeconds ?? 0;
    if (!Number.isSafeInteger(holdSeconds) || (holdSeconds as number) < 0) fail('INVALID_POLICY', `${key}: holdSeconds must be >= 0`);
    const withholdingBps = r.withholdingBps ?? 0;
    if (!Number.isInteger(withholdingBps) || (withholdingBps as number) < 0 || (withholdingBps as number) > MAX_WITHHOLDING_BPS) {
      fail('INVALID_POLICY', `${key}: withholdingBps must be 0-${MAX_WITHHOLDING_BPS}`);
    }
    if (r.reviewAboveMinor !== undefined && (typeof r.reviewAboveMinor !== 'string' || !AMOUNT.test(r.reviewAboveMinor))) {
      fail('INVALID_POLICY', `${key}: reviewAboveMinor must be an integer string`);
    }
    const approvalsRequired = r.approvalsRequired ?? 1;
    if (!Number.isInteger(approvalsRequired) || (approvalsRequired as number) < 1 || (approvalsRequired as number) > 5) {
      fail('INVALID_POLICY', `${key}: approvalsRequired must be 1-5`);
    }
    if (r.assets !== undefined && (!Array.isArray(r.assets) || r.assets.length === 0 || r.assets.some((a) => typeof a !== 'string' || !ASSET.test(a)))) {
      fail('INVALID_POLICY', `${key}: assets must be a non-empty list of asset codes`);
    }
    rules.set(key, {
      jurisdiction: key,
      rails: [...(rails as string[])],
      holdSeconds: holdSeconds as number,
      withholdingBps: withholdingBps as number,
      ...(r.reviewAboveMinor !== undefined ? { reviewAboveMinor: r.reviewAboveMinor as string } : {}),
      approvalsRequired: approvalsRequired as number,
      ...(r.assets !== undefined ? { assets: [...(r.assets as string[])] } : {}),
      blocked,
    });
  }
  return { rules };
}

/** Most specific rule for a payee jurisdiction; `null` when nothing (not even `*`) matches. */
export function resolveJurisdictionRule(policy: JurisdictionRoutingPolicy, jurisdiction: string): JurisdictionRule | null {
  const country = jurisdiction.slice(0, 2);
  return policy.rules.get(jurisdiction) ?? policy.rules.get(country) ?? policy.rules.get('*') ?? null;
}

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

export interface ReleasableEscrow {
  id: string;
  status: EscrowStatus;
  amountMinor: string;
  asset: string;
  /** Epoch milliseconds. */
  fundedAt?: number;
  /** The release that already paid this escrow, when status is `released`. */
  releaseId?: string;
}

export interface EscrowLedger {
  get(escrowId: string): Promise<ReleasableEscrow | null>;
  /** Must be idempotent for the same releaseId. */
  markReleased(escrowId: string, release: { releaseId: string; rail: string; reference: string; releasedAt: number }): Promise<void>;
}

export interface Payee {
  jurisdiction: string;
  /** Opaque account reference; passed to the rail, never logged. */
  accountRef: string;
}

/** Thrown by a rail. `not_sent` lets the release fail over to the next rail. */
export class RailError extends Error {
  readonly outcome: 'not_sent' | 'unknown' | 'rejected';

  constructor(message: string, outcome: 'not_sent' | 'unknown' | 'rejected') {
    super(message);
    this.name = 'RailError';
    this.outcome = outcome;
  }
}

export interface PayoutRail {
  id: string;
  pay(request: {
    idempotencyKey: string;
    escrowId: string;
    amountMinor: string;
    asset: string;
    payee: Payee;
  }): Promise<{ reference: string }>;
}

export type ReleaseStatus = 'released' | 'held' | 'review_required' | 'blocked' | 'failed';

export interface EscrowReleaseRecord {
  releaseId: string;
  escrowId: string;
  jurisdiction: string;
  accountRef: string;
  status: ReleaseStatus;
  matchedRule?: string;
  amountMinor?: string;
  withheldMinor?: string;
  netMinor?: string;
  rail?: string;
  railReference?: string;
  /** Rail with an unknown outcome; retries must use it again. */
  pinnedRail?: string;
  releasableAt?: number;
  reason?: string;
  retryable?: boolean;
  /** False if the payout succeeded but the escrow ledger was not updated yet. */
  escrowUpdated?: boolean;
  attempts: number;
  updatedAt: number;
}

export interface EscrowReleaseStore {
  load(releaseId: string): Promise<EscrowReleaseRecord | null>;
  save(record: EscrowReleaseRecord): Promise<void>;
}

export class InMemoryEscrowReleaseStore implements EscrowReleaseStore {
  private readonly records = new Map<string, EscrowReleaseRecord>();

  async load(releaseId: string): Promise<EscrowReleaseRecord | null> {
    const record = this.records.get(releaseId);
    return record ? { ...record } : null;
  }

  async save(record: EscrowReleaseRecord): Promise<void> {
    this.records.set(record.releaseId, { ...record });
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface EscrowReleaseRequest {
  escrowId: string;
  releaseId: string;
  payee: Payee;
  /** Distinct approver ids, for amounts above the rule's review threshold. */
  approvedBy?: string[];
}

export type EscrowReleaseDecision = Omit<EscrowReleaseRecord, 'accountRef'>;

export interface EscrowReleaseServiceOptions {
  policy: JurisdictionRoutingPolicy;
  ledger: EscrowLedger;
  rails: readonly PayoutRail[];
  store?: EscrowReleaseStore;
  events?: EscrowReleaseEvents;
  /** Epoch milliseconds. */
  now?: () => number;
}

function parseRequest(input: unknown): EscrowReleaseRequest {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) fail('INVALID_INPUT', 'release request must be an object');
  const data = input as Record<string, unknown>;
  if (typeof data.escrowId !== 'string' || !ID.test(data.escrowId)) fail('INVALID_INPUT', 'escrowId is invalid');
  if (typeof data.releaseId !== 'string' || !ID.test(data.releaseId)) fail('INVALID_INPUT', 'releaseId is invalid');
  const payee = data.payee as Record<string, unknown> | undefined;
  if (typeof payee !== 'object' || payee === null) fail('INVALID_INPUT', 'payee is required');
  if (typeof payee.jurisdiction !== 'string' || !JURISDICTION.test(payee.jurisdiction)) {
    fail('INVALID_INPUT', 'payee.jurisdiction must be ISO 3166-1 alpha-2 or ISO 3166-2');
  }
  if (typeof payee.accountRef !== 'string' || payee.accountRef.length < 1 || payee.accountRef.length > 128) {
    fail('INVALID_INPUT', 'payee.accountRef is required');
  }
  let approvedBy: string[] | undefined;
  if (data.approvedBy !== undefined) {
    if (!Array.isArray(data.approvedBy) || data.approvedBy.some((a) => typeof a !== 'string' || !ID.test(a))) {
      fail('INVALID_INPUT', 'approvedBy must be a list of actor ids');
    }
    approvedBy = [...new Set(data.approvedBy as string[])];
  }
  return {
    escrowId: data.escrowId,
    releaseId: data.releaseId,
    payee: { jurisdiction: payee.jurisdiction, accountRef: payee.accountRef },
    ...(approvedBy ? { approvedBy } : {}),
  };
}

function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, REASON_MAX);
}

function publicDecision(record: EscrowReleaseRecord): EscrowReleaseDecision {
  const { accountRef: _accountRef, ...decision } = record;
  return decision;
}

export function createEscrowReleaseService(options: EscrowReleaseServiceOptions) {
  const store = options.store ?? new InMemoryEscrowReleaseStore();
  const events = options.events ?? createEscrowReleaseEvents();
  const now = options.now ?? Date.now;
  const rails = new Map<string, PayoutRail>();
  for (const rail of options.rails) {
    if (!RAIL.test(rail.id) || rails.has(rail.id)) fail('INVALID_POLICY', `rail ${rail.id} is invalid or duplicated`);
    rails.set(rail.id, rail);
  }
  for (const rule of options.policy.rules.values()) {
    const unknown = rule.rails.find((rail) => !rails.has(rail));
    if (unknown) fail('INVALID_POLICY', `${rule.jurisdiction} routes to unconfigured rail ${unknown}`);
  }
  const inFlight = new Set<string>();

  async function decide(
    record: EscrowReleaseRecord,
    status: ReleaseStatus,
    fields: Partial<EscrowReleaseRecord>,
    event: Omit<EscrowReleaseEvent, 'name' | 'escrowId' | 'releaseId' | 'jurisdiction' | 'matchedRule'> = {},
    correlationId?: string,
  ): Promise<EscrowReleaseDecision> {
    for (const key of ['reason', 'retryable', 'releasableAt'] as const) delete record[key];
    Object.assign(record, fields, { status, updatedAt: now() });
    await store.save(record);
    events.emit({
      name: `escrow_release.${status}`,
      escrowId: record.escrowId,
      releaseId: record.releaseId,
      jurisdiction: record.jurisdiction,
      matchedRule: record.matchedRule,
      ...(record.reason ? { reason: record.reason } : {}),
      ...(record.retryable !== undefined ? { retryable: record.retryable } : {}),
      ...event,
      correlationId,
    });
    return publicDecision(record);
  }

  async function finishLedger(record: EscrowReleaseRecord, correlationId?: string): Promise<EscrowReleaseDecision> {
    try {
      await options.ledger.markReleased(record.escrowId, {
        releaseId: record.releaseId,
        rail: record.rail!,
        reference: record.railReference!,
        releasedAt: record.updatedAt,
      });
      record.escrowUpdated = true;
    } catch (error) {
      record.escrowUpdated = false;
      events.emit({
        name: 'escrow_release.failed',
        escrowId: record.escrowId,
        releaseId: record.releaseId,
        jurisdiction: record.jurisdiction,
        rail: record.rail,
        reason: `escrow_ledger_update_failed: ${reasonOf(error)}`,
        retryable: true,
        correlationId,
      });
    }
    record.updatedAt = now();
    await store.save(record);
    return publicDecision(record);
  }

  async function pay(
    record: EscrowReleaseRecord,
    rule: JurisdictionRule,
    escrow: ReleasableEscrow,
    payee: Payee,
    correlationId?: string,
  ): Promise<EscrowReleaseDecision> {
    const candidates = record.pinnedRail ? [record.pinnedRail] : rule.rails;
    const started = now();
    for (const [index, railId] of candidates.entries()) {
      record.attempts += 1;
      try {
        const { reference } = await rails.get(railId)!.pay({
          idempotencyKey: `escrow_release:${record.releaseId}`,
          escrowId: record.escrowId,
          amountMinor: record.netMinor!,
          asset: escrow.asset,
          payee,
        });
        delete record.pinnedRail;
        events.trace({
          name: 'escrow_release.execute',
          releaseId: record.releaseId,
          escrowId: record.escrowId,
          jurisdiction: record.jurisdiction,
          durationMs: now() - started,
          status: 'ok',
          attributes: { rail: railId, attempts: record.attempts },
        });
        await decide(
          record,
          'released',
          { rail: railId, railReference: reference },
          { rail: railId, amountMinor: record.netMinor, withheldMinor: record.withheldMinor },
          correlationId,
        );
        return finishLedger(record, correlationId);
      } catch (error) {
        const outcome = error instanceof RailError ? error.outcome : 'unknown';
        const reason = `${railId}: ${reasonOf(error)}`;
        const next = candidates[index + 1];
        if (outcome === 'not_sent' && next) {
          events.emit({
            name: 'escrow_release.rail_failover',
            escrowId: record.escrowId,
            releaseId: record.releaseId,
            jurisdiction: record.jurisdiction,
            rail: railId,
            reason: `${reason} -> ${next}`,
            correlationId,
          });
          continue;
        }
        events.trace({
          name: 'escrow_release.execute',
          releaseId: record.releaseId,
          escrowId: record.escrowId,
          jurisdiction: record.jurisdiction,
          durationMs: now() - started,
          status: 'error',
          attributes: { rail: railId, outcome, attempts: record.attempts },
        });
        if (outcome === 'unknown') {
          // The payment may have gone out: only this rail may be retried.
          return decide(record, 'failed', { rail: railId, pinnedRail: railId, reason, retryable: true }, { rail: railId }, correlationId);
        }
        delete record.pinnedRail;
        return decide(
          record,
          'failed',
          { rail: railId, reason, retryable: outcome === 'not_sent' },
          { rail: railId },
          correlationId,
        );
      }
    }
    return decide(record, 'failed', { reason: 'no rail available', retryable: true }, {}, correlationId);
  }

  async function release(input: unknown, context: { correlationId?: string } = {}): Promise<EscrowReleaseDecision> {
    let request: EscrowReleaseRequest;
    try {
      request = parseRequest(input);
    } catch (error) {
      events.emit({ name: 'escrow_release.rejected', reason: 'invalid_input', correlationId: context.correlationId });
      throw error;
    }
    const { correlationId } = context;
    function reject(code: EscrowReleaseErrorCode, message: string): never {
      events.emit({
        name: 'escrow_release.rejected',
        escrowId: request.escrowId,
        releaseId: request.releaseId,
        jurisdiction: request.payee.jurisdiction,
        reason: code.toLowerCase(),
        correlationId,
      });
      fail(code, message);
    }

    if (inFlight.has(request.escrowId)) reject('RELEASE_IN_PROGRESS', `escrow ${request.escrowId} is being released`);
    inFlight.add(request.escrowId);
    try {
      const existing = await store.load(request.releaseId);
      if (
        existing &&
        (existing.escrowId !== request.escrowId ||
          existing.jurisdiction !== request.payee.jurisdiction ||
          existing.accountRef !== request.payee.accountRef)
      ) {
        reject('RELEASE_CONFLICT', `release ${request.releaseId} was used for a different escrow or payee`);
      }
      if (existing?.status === 'released') {
        return existing.escrowUpdated === false ? finishLedger(existing, correlationId) : publicDecision(existing);
      }
      if (existing?.status === 'blocked' || (existing?.status === 'failed' && existing.retryable === false)) {
        return publicDecision(existing);
      }

      const escrow = await options.ledger.get(request.escrowId);
      if (!escrow) reject('ESCROW_NOT_FOUND', `escrow ${request.escrowId} was not found`);
      if (escrow.status !== 'funded') {
        reject('ESCROW_NOT_RELEASABLE', `escrow ${request.escrowId} is ${escrow.status}${escrow.releaseId ? ` by ${escrow.releaseId}` : ''}`);
      }
      if (!AMOUNT.test(escrow.amountMinor) || escrow.amountMinor === '0') {
        reject('ESCROW_NOT_RELEASABLE', `escrow ${request.escrowId} has no releasable amount`);
      }

      const record: EscrowReleaseRecord = existing ?? {
        releaseId: request.releaseId,
        escrowId: request.escrowId,
        jurisdiction: request.payee.jurisdiction,
        accountRef: request.payee.accountRef,
        status: 'held',
        attempts: 0,
        updatedAt: now(),
      };

      const rule = resolveJurisdictionRule(options.policy, request.payee.jurisdiction);
      if (!rule) {
        return decide(record, 'blocked', { reason: 'no_route', retryable: false }, {}, correlationId);
      }
      record.matchedRule = rule.jurisdiction;
      if (rule.blocked) {
        return decide(record, 'blocked', { reason: 'jurisdiction_blocked', retryable: false }, {}, correlationId);
      }
      if (rule.assets && !rule.assets.includes(escrow.asset)) {
        return decide(record, 'blocked', { reason: `asset_not_permitted: ${escrow.asset}`, retryable: false }, {}, correlationId);
      }

      const amount = BigInt(escrow.amountMinor);
      const withheld = (amount * BigInt(rule.withholdingBps)) / BigInt(MAX_WITHHOLDING_BPS);
      Object.assign(record, {
        amountMinor: escrow.amountMinor,
        withheldMinor: withheld.toString(),
        netMinor: (amount - withheld).toString(),
      });

      const releasableAt = (escrow.fundedAt ?? 0) + rule.holdSeconds * 1000;
      if (rule.holdSeconds > 0 && (escrow.fundedAt === undefined || now() < releasableAt)) {
        return decide(
          record,
          'held',
          { reason: escrow.fundedAt === undefined ? 'funding_time_unknown' : 'hold_period', releasableAt, retryable: true },
          {},
          correlationId,
        );
      }
      if (rule.reviewAboveMinor !== undefined && amount > BigInt(rule.reviewAboveMinor)) {
        const approvals = request.approvedBy?.length ?? 0;
        if (approvals < rule.approvalsRequired) {
          return decide(
            record,
            'review_required',
            { reason: `needs ${rule.approvalsRequired} approval(s), has ${approvals}`, retryable: true },
            { amountMinor: escrow.amountMinor },
            correlationId,
          );
        }
      }
      return await pay(record, rule, escrow, request.payee, correlationId);
    } finally {
      inFlight.delete(request.escrowId);
    }
  }

  return {
    release,
    /** Where a payee in this jurisdiction would be routed; for previews and support tooling. */
    route(jurisdiction: string): JurisdictionRule | null {
      if (!JURISDICTION.test(jurisdiction)) fail('INVALID_INPUT', 'jurisdiction is invalid');
      return resolveJurisdictionRule(options.policy, jurisdiction);
    },
    async get(releaseId: string): Promise<EscrowReleaseDecision | null> {
      const record = await store.load(releaseId);
      return record ? publicDecision(record) : null;
    },
  };
}

export type EscrowReleaseService = ReturnType<typeof createEscrowReleaseService>;
