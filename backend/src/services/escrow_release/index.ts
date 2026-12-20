/**
 * Escrow release service with jurisdictional routing (#1734).
 *
 * Resolves the effective compliance jurisdiction for an escrow release using
 * either an explicit normalized jurisdiction (`US`, `US-CA`, `DE`, ...) or
 * structured evidence signals via `TaxJurisdictionResolver`, selects the
 * highest-specificity settlement rail (subdivision -> country -> regional
 * group -> optional fallback), enforces blocked-jurisdiction fail-closed
 * policies and automatic compliance hold thresholds, guarantees per-request
 * idempotency and single-release escrow invariants, and emits structured
 * `escrow_release.*` observability events.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  EscrowReleaseEventBus,
  type EscrowReleaseEventSink,
} from '../../events/escrow_release.js';
import {
  TaxJurisdictionResolver,
  buildJurisdiction,
  normalizeCountry,
  normalizeSubdivision,
  type JurisdictionSource,
  type TaxJurisdictionSignals,
} from '../../events/tax_jurisdiction_mapping/index.js';

export type SettlementRail =
  | 'stellar_usdc'
  | 'sepa_instant'
  | 'ach'
  | 'faster_payments'
  | 'local_bank';

export type EscrowReleaseStatus = 'released' | 'held_for_review';

export type RouteMatchScope = 'subdivision' | 'country' | 'region' | 'default';

export interface JurisdictionalRouteRule {
  /** Target code: `US-CA`, `US`, `EEA`, or `default`. */
  target: string;
  rail: SettlementRail;
  /** Uppercase ISO-4217 currency codes permitted on this route. */
  allowedCurrencies: readonly string[];
  /**
   * Maximum amount in minor units eligible for immediate auto-release.
   * Releases strictly above this limit transition to `held_for_review`.
   */
  maxAutoReleaseMinor?: number;
  /** Mandatory settlement cooling-off window in seconds (default 0). */
  coolingOffSeconds?: number;
  /** Compliance regimes attached to releases routed via this rule. */
  complianceTags?: readonly string[];
}

export interface EscrowReleaseRoutingConfig {
  /** ISO country or `CC-SUB` codes that must always be refused (fail-closed). */
  blockedJurisdictions?: readonly string[];
  /** Optional regional groupings such as `{ EEA: ['DE', 'FR', 'NL'] }`. */
  regions?: Readonly<Record<string, readonly string[]>>;
  /** Routing rules evaluated from most specific to least specific. */
  rules: readonly JurisdictionalRouteRule[];
}

export interface ResolvedEscrowRoute {
  jurisdiction: string;
  country: string;
  subdivision: string | null;
  source: JurisdictionSource | 'explicit';
  matchedTarget: string;
  matchScope: RouteMatchScope;
  rail: SettlementRail;
  coolingOffSeconds: number;
  maxAutoReleaseMinor: number | null;
  complianceTags: string[];
}

export interface EscrowReleaseRequest {
  escrowId: string;
  tenantId: string;
  beneficiaryId: string;
  /** Positive integer in currency minor units (e.g. cents / stroops). */
  amountMinor: number;
  /** ISO-4217 currency code (e.g. `USD`, `EUR`, `USDC`). */
  currency: string;
  /** Caller-supplied idempotency key for safe retries. */
  idempotencyKey: string;
  /** Explicit jurisdiction (`US`, `US-CA`, `DE`) when already verified. */
  jurisdiction?: string;
  /** Fallback jurisdiction signals resolved via `TaxJurisdictionResolver`. */
  jurisdictionSignals?: TaxJurisdictionSignals;
  /** Optional correlation / trace id propagated to events and rail dispatch. */
  correlationId?: string;
}

export interface RailDispatchCommand {
  releaseId: string;
  escrowId: string;
  tenantId: string;
  beneficiaryId: string;
  amountMinor: number;
  currency: string;
  jurisdiction: string;
  rail: SettlementRail;
  idempotencyKey: string;
  correlationId?: string;
}

export interface RailDispatchReceipt {
  railReference: string;
  dispatchedAt: number;
}

export interface EscrowRailDispatcher {
  dispatch(command: RailDispatchCommand): Promise<RailDispatchReceipt>;
}

export interface EscrowReleaseDecision {
  releaseId: string;
  escrowId: string;
  tenantId: string;
  beneficiaryId: string;
  amountMinor: number;
  currency: string;
  status: EscrowReleaseStatus;
  route: ResolvedEscrowRoute;
  railReference: string | null;
  holdReason: string | null;
  availableAt: number;
  createdAt: number;
  replayed: boolean;
}

export type EscrowReleaseErrorCode =
  | 'INVALID_REQUEST'
  | 'UNRESOLVED_JURISDICTION'
  | 'JURISDICTION_BLOCKED'
  | 'UNSUPPORTED_JURISDICTION'
  | 'UNSUPPORTED_CURRENCY'
  | 'IDEMPOTENCY_CONFLICT'
  | 'ESCROW_ALREADY_RELEASED'
  | 'RAIL_DISPATCH_FAILED';

export const ESCROW_RELEASE_HTTP_STATUS: Record<EscrowReleaseErrorCode, number> = {
  INVALID_REQUEST: 422,
  UNRESOLVED_JURISDICTION: 422,
  JURISDICTION_BLOCKED: 403,
  UNSUPPORTED_JURISDICTION: 422,
  UNSUPPORTED_CURRENCY: 422,
  IDEMPOTENCY_CONFLICT: 409,
  ESCROW_ALREADY_RELEASED: 409,
  RAIL_DISPATCH_FAILED: 502,
};

export class EscrowReleaseError extends Error {
  readonly code: EscrowReleaseErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(
    code: EscrowReleaseErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'EscrowReleaseError';
    this.code = code;
    this.status = ESCROW_RELEASE_HTTP_STATUS[code];
    this.details = details;
  }
}

export interface StoredIdempotencyRecord {
  requestDigest: string;
  decision: EscrowReleaseDecision;
}

export interface EscrowReleaseStore {
  getByIdempotencyKey(idempotencyKey: string): Promise<StoredIdempotencyRecord | null>;
  getByEscrowId(escrowId: string): Promise<EscrowReleaseDecision | null>;
  save(idempotencyKey: string, requestDigest: string, decision: EscrowReleaseDecision): Promise<void>;
}

function cloneDecision(decision: EscrowReleaseDecision, replayed: boolean): EscrowReleaseDecision {
  return {
    ...decision,
    route: {
      ...decision.route,
      complianceTags: [...decision.route.complianceTags],
    },
    replayed,
  };
}

export class InMemoryEscrowReleaseStore implements EscrowReleaseStore {
  private readonly byKey = new Map<string, StoredIdempotencyRecord>();
  private readonly byEscrow = new Map<string, EscrowReleaseDecision>();

  async getByIdempotencyKey(idempotencyKey: string): Promise<StoredIdempotencyRecord | null> {
    const existing = this.byKey.get(idempotencyKey);
    if (!existing) return null;
    return {
      requestDigest: existing.requestDigest,
      decision: cloneDecision(existing.decision, false),
    };
  }

  async getByEscrowId(escrowId: string): Promise<EscrowReleaseDecision | null> {
    const existing = this.byEscrow.get(escrowId);
    return existing ? cloneDecision(existing, false) : null;
  }

  async save(
    idempotencyKey: string,
    requestDigest: string,
    decision: EscrowReleaseDecision,
  ): Promise<void> {
    const stored = cloneDecision(decision, false);
    this.byKey.set(idempotencyKey, { requestDigest, decision: stored });
    this.byEscrow.set(decision.escrowId, stored);
  }
}

export const EEA_COUNTRIES = [
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR',
  'DE', 'GR', 'HU', 'IS', 'IE', 'IT', 'LV', 'LI', 'LT', 'LU',
  'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
] as const;

export const DEFAULT_BLOCKED_JURISDICTIONS = ['CU', 'IR', 'KP', 'SY'] as const;

export const DEFAULT_ESCROW_ROUTING_CONFIG: EscrowReleaseRoutingConfig = {
  blockedJurisdictions: DEFAULT_BLOCKED_JURISDICTIONS,
  regions: {
    EEA: EEA_COUNTRIES,
  },
  rules: [
    {
      target: 'US-NY',
      rail: 'ach',
      allowedCurrencies: ['USD'],
      maxAutoReleaseMinor: 500_000,
      coolingOffSeconds: 300,
      complianceTags: ['finCEN', 'nydfs_bitlicense'],
    },
    {
      target: 'US',
      rail: 'ach',
      allowedCurrencies: ['USD', 'USDC'],
      maxAutoReleaseMinor: 1_000_000,
      coolingOffSeconds: 0,
      complianceTags: ['finCEN', 'nacha'],
    },
    {
      target: 'GB',
      rail: 'faster_payments',
      allowedCurrencies: ['GBP', 'USDC'],
      maxAutoReleaseMinor: 800_000,
      coolingOffSeconds: 0,
      complianceTags: ['fca_psr'],
    },
    {
      target: 'EEA',
      rail: 'sepa_instant',
      allowedCurrencies: ['EUR', 'USDC'],
      maxAutoReleaseMinor: 1_000_000,
      coolingOffSeconds: 0,
      complianceTags: ['psd2', 'mica_travel_rule'],
    },
    {
      target: 'SG',
      rail: 'stellar_usdc',
      allowedCurrencies: ['USDC', 'SGD'],
      maxAutoReleaseMinor: 2_000_000,
      coolingOffSeconds: 0,
      complianceTags: ['mas_psa'],
    },
  ],
};

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY_CODE = /^[A-Z]{3,6}$/;
const EXPLICIT_JURISDICTION = /^([A-Za-z]{2,3})(?:-([A-Za-z0-9]{1,3}))?$/;

function normalizeExplicitJurisdiction(raw: string): {
  country: string;
  subdivision: string | null;
  jurisdiction: string;
} | null {
  const match = EXPLICIT_JURISDICTION.exec(raw.trim());
  if (!match) return null;
  const country = normalizeCountry(match[1]);
  if (!country) return null;
  const subdivision = match[2] ? normalizeSubdivision(match[2]) : null;
  if (match[2] && !subdivision) return null;
  return { country, subdivision, jurisdiction: buildJurisdiction(country, subdivision) };
}

function digestRequest(
  req: EscrowReleaseRequest,
  normalizedCurrency: string,
  jurisdiction: string,
): string {
  const canonical = JSON.stringify({
    escrowId: req.escrowId,
    tenantId: req.tenantId,
    beneficiaryId: req.beneficiaryId,
    amountMinor: req.amountMinor,
    currency: normalizedCurrency,
    jurisdiction,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export class JurisdictionalEscrowRouter {
  private readonly blocked: Set<string>;
  private readonly countryToRegions: Map<string, string[]>;
  private readonly rulesByTarget: Map<string, JurisdictionalRouteRule>;

  constructor(config: EscrowReleaseRoutingConfig = DEFAULT_ESCROW_ROUTING_CONFIG) {
    this.blocked = new Set(
      (config.blockedJurisdictions ?? []).map((code) => code.trim().toUpperCase()),
    );
    this.countryToRegions = new Map();
    for (const [region, countries] of Object.entries(config.regions ?? {})) {
      const regionKey = region.trim().toUpperCase();
      for (const country of countries) {
        const normalized = normalizeCountry(country);
        if (!normalized) continue;
        const list = this.countryToRegions.get(normalized) ?? [];
        if (!list.includes(regionKey)) list.push(regionKey);
        this.countryToRegions.set(normalized, list);
      }
    }
    this.rulesByTarget = new Map();
    for (const rule of config.rules) {
      const key = rule.target.trim().toLowerCase() === 'default'
        ? 'default'
        : rule.target.trim().toUpperCase();
      if (this.rulesByTarget.has(key)) {
        throw new EscrowReleaseError(
          'INVALID_REQUEST',
          `duplicate jurisdictional route rule for target "${rule.target}"`,
        );
      }
      this.rulesByTarget.set(key, {
        ...rule,
        target: key,
        allowedCurrencies: rule.allowedCurrencies.map((c) => c.trim().toUpperCase()),
        complianceTags: [...(rule.complianceTags ?? [])],
      });
    }
  }

  /**
   * Resolve the routing rule for a normalized jurisdiction and currency.
   * Order: blocked check -> subdivision -> country -> region -> default.
   * Fails closed if blocked or unmapped.
   */
  route(params: {
    country: string;
    subdivision: string | null;
    jurisdiction: string;
    source: JurisdictionSource | 'explicit';
    currency: string;
  }): ResolvedEscrowRoute {
    const { country, subdivision, jurisdiction, source, currency } = params;

    if (this.blocked.has(jurisdiction) || this.blocked.has(country)) {
      throw new EscrowReleaseError(
        'JURISDICTION_BLOCKED',
        `escrow releases are prohibited for jurisdiction ${jurisdiction}`,
        { jurisdiction, country },
      );
    }

    let matchedRule: JurisdictionalRouteRule | undefined;
    let matchScope: RouteMatchScope = 'default';

    if (subdivision && this.rulesByTarget.has(jurisdiction)) {
      matchedRule = this.rulesByTarget.get(jurisdiction);
      matchScope = 'subdivision';
    } else if (this.rulesByTarget.has(country)) {
      matchedRule = this.rulesByTarget.get(country);
      matchScope = 'country';
    } else {
      for (const region of this.countryToRegions.get(country) ?? []) {
        const candidate = this.rulesByTarget.get(region);
        if (candidate) {
          matchedRule = candidate;
          matchScope = 'region';
          break;
        }
      }
      if (!matchedRule && this.rulesByTarget.has('default')) {
        matchedRule = this.rulesByTarget.get('default');
        matchScope = 'default';
      }
    }

    if (!matchedRule) {
      throw new EscrowReleaseError(
        'UNSUPPORTED_JURISDICTION',
        `no jurisdictional settlement route configured for ${jurisdiction}`,
        { jurisdiction, country },
      );
    }

    if (!matchedRule.allowedCurrencies.includes(currency)) {
      throw new EscrowReleaseError(
        'UNSUPPORTED_CURRENCY',
        `currency ${currency} is not permitted on ${matchedRule.rail} for ${jurisdiction}`,
        {
          jurisdiction,
          rail: matchedRule.rail,
          currency,
          allowedCurrencies: [...matchedRule.allowedCurrencies],
        },
      );
    }

    return {
      jurisdiction,
      country,
      subdivision,
      source,
      matchedTarget: matchedRule.target,
      matchScope,
      rail: matchedRule.rail,
      coolingOffSeconds: Math.max(0, matchedRule.coolingOffSeconds ?? 0),
      maxAutoReleaseMinor: matchedRule.maxAutoReleaseMinor ?? null,
      complianceTags: [...(matchedRule.complianceTags ?? [])],
    };
  }
}

export interface EscrowReleaseServiceOptions {
  router?: JurisdictionalEscrowRouter;
  jurisdictionResolver?: TaxJurisdictionResolver;
  store?: EscrowReleaseStore;
  dispatcher?: EscrowRailDispatcher;
  events?: EscrowReleaseEventSink;
  now?: () => number;
  generateReleaseId?: () => string;
}

class DefaultInMemoryRailDispatcher implements EscrowRailDispatcher {
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  async dispatch(command: RailDispatchCommand): Promise<RailDispatchReceipt> {
    const hash = createHash('sha256')
      .update(`${command.rail}:${command.escrowId}:${command.releaseId}`)
      .digest('hex')
      .slice(0, 16);
    return {
      railReference: `${command.rail}_${hash}`,
      dispatchedAt: this.now(),
    };
  }
}

export class EscrowReleaseService {
  private readonly router: JurisdictionalEscrowRouter;
  private readonly jurisdictionResolver: TaxJurisdictionResolver;
  private readonly store: EscrowReleaseStore;
  private readonly dispatcher: EscrowRailDispatcher;
  readonly events: EscrowReleaseEventSink;
  private readonly now: () => number;
  private readonly generateReleaseId: () => string;

  constructor(options: EscrowReleaseServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.router = options.router ?? new JurisdictionalEscrowRouter();
    this.jurisdictionResolver = options.jurisdictionResolver ?? new TaxJurisdictionResolver();
    this.store = options.store ?? new InMemoryEscrowReleaseStore();
    this.dispatcher = options.dispatcher ?? new DefaultInMemoryRailDispatcher(this.now);
    this.events = options.events ?? new EscrowReleaseEventBus({ now: this.now });
    this.generateReleaseId = options.generateReleaseId ?? (() => `rel_${randomUUID()}`);
  }

  async release(request: EscrowReleaseRequest): Promise<EscrowReleaseDecision> {
    this.validateRequest(request);
    const currency = request.currency.trim().toUpperCase();

    const resolvedJurisdiction = this.resolveJurisdiction(request);
    const requestDigest = digestRequest(request, currency, resolvedJurisdiction.jurisdiction);

    const existingByKey = await this.store.getByIdempotencyKey(request.idempotencyKey);
    if (existingByKey) {
      if (existingByKey.requestDigest !== requestDigest) {
        this.events.emit({
          name: 'escrow_release.failed',
          escrowId: request.escrowId,
          tenantId: request.tenantId,
          jurisdiction: resolvedJurisdiction.jurisdiction,
          idempotencyKey: request.idempotencyKey,
          correlationId: request.correlationId,
          reason: 'idempotency_conflict',
        });
        throw new EscrowReleaseError(
          'IDEMPOTENCY_CONFLICT',
          'idempotency key was already used with a different escrow release payload',
          { idempotencyKey: request.idempotencyKey, escrowId: request.escrowId },
        );
      }

      const replayed = cloneDecision(existingByKey.decision, true);
      this.events.emit({
        name: 'escrow_release.replayed',
        escrowId: replayed.escrowId,
        tenantId: replayed.tenantId,
        jurisdiction: replayed.route.jurisdiction,
        matchedRule: replayed.route.matchedTarget,
        rail: replayed.route.rail,
        currency: replayed.currency,
        amountMinor: replayed.amountMinor,
        releaseId: replayed.releaseId,
        idempotencyKey: request.idempotencyKey,
        correlationId: request.correlationId,
      });
      return replayed;
    }

    const existingEscrow = await this.store.getByEscrowId(request.escrowId);
    if (existingEscrow) {
      this.events.emit({
        name: 'escrow_release.failed',
        escrowId: request.escrowId,
        tenantId: request.tenantId,
        jurisdiction: resolvedJurisdiction.jurisdiction,
        idempotencyKey: request.idempotencyKey,
        correlationId: request.correlationId,
        reason: 'escrow_already_released',
      });
      throw new EscrowReleaseError(
        'ESCROW_ALREADY_RELEASED',
        `escrow ${request.escrowId} already has release ${existingEscrow.releaseId}`,
        { escrowId: request.escrowId, existingReleaseId: existingEscrow.releaseId },
      );
    }

    let route: ResolvedEscrowRoute;
    try {
      route = this.router.route({
        ...resolvedJurisdiction,
        currency,
      });
    } catch (error) {
      if (error instanceof EscrowReleaseError) {
        const isBlocked = error.code === 'JURISDICTION_BLOCKED';
        this.events.emit({
          name: isBlocked ? 'escrow_release.blocked' : 'escrow_release.failed',
          escrowId: request.escrowId,
          tenantId: request.tenantId,
          jurisdiction: resolvedJurisdiction.jurisdiction,
          currency,
          amountMinor: request.amountMinor,
          idempotencyKey: request.idempotencyKey,
          correlationId: request.correlationId,
          reason: error.code.toLowerCase(),
        });
      }
      throw error;
    }

    this.events.emit({
      name: 'escrow_release.routed',
      escrowId: request.escrowId,
      tenantId: request.tenantId,
      jurisdiction: route.jurisdiction,
      matchedRule: route.matchedTarget,
      rail: route.rail,
      currency,
      amountMinor: request.amountMinor,
      idempotencyKey: request.idempotencyKey,
      correlationId: request.correlationId,
      complianceTags: route.complianceTags,
    });

    const createdAt = this.now();
    const releaseId = this.generateReleaseId();
    const availableAt = createdAt + route.coolingOffSeconds * 1000;

    if (
      route.maxAutoReleaseMinor !== null &&
      request.amountMinor > route.maxAutoReleaseMinor
    ) {
      const heldDecision: EscrowReleaseDecision = {
        releaseId,
        escrowId: request.escrowId,
        tenantId: request.tenantId,
        beneficiaryId: request.beneficiaryId,
        amountMinor: request.amountMinor,
        currency,
        status: 'held_for_review',
        route,
        railReference: null,
        holdReason: 'amount_exceeds_jurisdiction_auto_release_limit',
        availableAt,
        createdAt,
        replayed: false,
      };
      await this.store.save(request.idempotencyKey, requestDigest, heldDecision);
      this.events.emit({
        name: 'escrow_release.held',
        escrowId: request.escrowId,
        tenantId: request.tenantId,
        jurisdiction: route.jurisdiction,
        matchedRule: route.matchedTarget,
        rail: route.rail,
        currency,
        amountMinor: request.amountMinor,
        releaseId,
        idempotencyKey: request.idempotencyKey,
        correlationId: request.correlationId,
        reason: 'amount_exceeds_jurisdiction_auto_release_limit',
        complianceTags: route.complianceTags,
      });
      return cloneDecision(heldDecision, false);
    }

    let receipt: RailDispatchReceipt;
    try {
      receipt = await this.dispatcher.dispatch({
        releaseId,
        escrowId: request.escrowId,
        tenantId: request.tenantId,
        beneficiaryId: request.beneficiaryId,
        amountMinor: request.amountMinor,
        currency,
        jurisdiction: route.jurisdiction,
        rail: route.rail,
        idempotencyKey: request.idempotencyKey,
        correlationId: request.correlationId,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.events.emit({
        name: 'escrow_release.failed',
        escrowId: request.escrowId,
        tenantId: request.tenantId,
        jurisdiction: route.jurisdiction,
        matchedRule: route.matchedTarget,
        rail: route.rail,
        currency,
        amountMinor: request.amountMinor,
        releaseId,
        idempotencyKey: request.idempotencyKey,
        correlationId: request.correlationId,
        reason: 'rail_dispatch_failed',
      });
      throw new EscrowReleaseError(
        'RAIL_DISPATCH_FAILED',
        `failed to dispatch escrow release on ${route.rail}: ${detail}`,
        { rail: route.rail, escrowId: request.escrowId },
      );
    }

    const decision: EscrowReleaseDecision = {
      releaseId,
      escrowId: request.escrowId,
      tenantId: request.tenantId,
      beneficiaryId: request.beneficiaryId,
      amountMinor: request.amountMinor,
      currency,
      status: 'released',
      route,
      railReference: receipt.railReference,
      holdReason: null,
      availableAt,
      createdAt,
      replayed: false,
    };
    await this.store.save(request.idempotencyKey, requestDigest, decision);

    this.events.emit({
      name: 'escrow_release.released',
      escrowId: request.escrowId,
      tenantId: request.tenantId,
      jurisdiction: route.jurisdiction,
      matchedRule: route.matchedTarget,
      rail: route.rail,
      currency,
      amountMinor: request.amountMinor,
      releaseId,
      idempotencyKey: request.idempotencyKey,
      correlationId: request.correlationId,
      complianceTags: route.complianceTags,
    });

    return cloneDecision(decision, false);
  }

  private validateRequest(request: EscrowReleaseRequest): void {
    if (!SAFE_ID.test(request.escrowId)) {
      throw new EscrowReleaseError('INVALID_REQUEST', 'escrowId must be a valid identifier');
    }
    if (!SAFE_ID.test(request.tenantId)) {
      throw new EscrowReleaseError('INVALID_REQUEST', 'tenantId must be a valid identifier');
    }
    if (!SAFE_ID.test(request.beneficiaryId)) {
      throw new EscrowReleaseError('INVALID_REQUEST', 'beneficiaryId must be a valid identifier');
    }
    if (!SAFE_ID.test(request.idempotencyKey)) {
      throw new EscrowReleaseError('INVALID_REQUEST', 'idempotencyKey must be a valid identifier');
    }
    if (!Number.isSafeInteger(request.amountMinor) || request.amountMinor <= 0) {
      throw new EscrowReleaseError('INVALID_REQUEST', 'amountMinor must be a positive safe integer');
    }
    if (!CURRENCY_CODE.test(request.currency.trim().toUpperCase())) {
      throw new EscrowReleaseError('INVALID_REQUEST', 'currency must be a valid 3-6 letter code');
    }
  }

  private resolveJurisdiction(request: EscrowReleaseRequest): {
    country: string;
    subdivision: string | null;
    jurisdiction: string;
    source: JurisdictionSource | 'explicit';
  } {
    if (request.jurisdiction !== undefined) {
      const normalized = normalizeExplicitJurisdiction(request.jurisdiction);
      if (!normalized) {
        this.events.emit({
          name: 'escrow_release.failed',
          escrowId: request.escrowId,
          tenantId: request.tenantId,
          idempotencyKey: request.idempotencyKey,
          correlationId: request.correlationId,
          reason: 'invalid_jurisdiction',
        });
        throw new EscrowReleaseError(
          'UNRESOLVED_JURISDICTION',
          `invalid jurisdiction "${request.jurisdiction}"`,
        );
      }
      return { ...normalized, source: 'explicit' };
    }

    if (request.jurisdictionSignals) {
      const resolved = this.jurisdictionResolver.resolve(request.jurisdictionSignals);
      if (resolved) {
        return {
          country: resolved.country,
          subdivision: resolved.subdivision,
          jurisdiction: resolved.jurisdiction,
          source: resolved.source,
        };
      }
    }

    this.events.emit({
      name: 'escrow_release.failed',
      escrowId: request.escrowId,
      tenantId: request.tenantId,
      idempotencyKey: request.idempotencyKey,
      correlationId: request.correlationId,
      reason: 'unresolved_jurisdiction',
    });
    throw new EscrowReleaseError(
      'UNRESOLVED_JURISDICTION',
      'unable to determine jurisdiction from explicit code or signals',
    );
  }
}
