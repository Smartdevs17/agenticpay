/**
 * Tax jurisdiction mapping: strategy-pattern dispatch (#1764).
 *
 * Payment events carry jurisdiction evidence from several places (tax id,
 * billing address, shipping address, customer declaration, IP geolocation).
 * Each source is a strategy with a priority. The resolver walks strategies in
 * priority order, lets each one normalise its own signal (country aliases,
 * case, subdivision format), and uses the first credible result. A source that
 * is missing, malformed or unsupported returns null, so resolution falls
 * through to the next strategy instead of guessing.
 *
 * New sources are added with `TaxJurisdictionResolver.register` without
 * touching the existing strategies. Every decision emits one structured
 * `tax_jurisdiction.*` event and updates counters.
 */

export type JurisdictionSource =
  | 'tax_id'
  | 'customer_declared'
  | 'billing_address'
  | 'shipping_address'
  | 'ip_geo'
  | string;

export type JurisdictionConfidence = 'documented' | 'declared' | 'inferred';

export interface TaxJurisdictionSignals {
  taxId?: { country?: string | null } | null;
  billingAddress?: { country?: string | null; subdivision?: string | null } | null;
  shippingAddress?: { country?: string | null; subdivision?: string | null } | null;
  customerDeclared?: { country?: string | null; subdivision?: string | null } | null;
  ipGeo?: { country?: string | null } | null;
}

export interface NormalizedJurisdiction {
  /** ISO 3166-1 alpha-2 country code. */
  country: string;
  /** ISO 3166-2 subdivision code without the country prefix, when present. */
  subdivision: string | null;
  /** `US` or `US-CA`. */
  jurisdiction: string;
  source: JurisdictionSource;
  confidence: JurisdictionConfidence;
}

export interface JurisdictionStrategy {
  readonly source: JurisdictionSource;
  /** Lower runs first. Equal priorities keep registration order. */
  readonly priority: number;
  readonly confidence: JurisdictionConfidence;
  resolve(signals: TaxJurisdictionSignals): NormalizedJurisdiction | null;
}

export type TaxJurisdictionErrorCode = 'INVALID_SIGNAL' | 'UNRESOLVED';

export class TaxJurisdictionError extends Error {
  readonly code: TaxJurisdictionErrorCode;

  constructor(code: TaxJurisdictionErrorCode, message: string) {
    super(message);
    this.name = 'TaxJurisdictionError';
    this.code = code;
  }
}

const COUNTRY_ALIASES: Record<string, string> = {
  UK: 'GB',
  USA: 'US',
  UAE: 'AE',
  EL: 'GR',
};

const COUNTRY = /^[A-Z]{2}$/;
const SUBDIVISION = /^[A-Z0-9]{1,3}$/;

/** Uppercase a country code and map common aliases; null when unusable. */
export function normalizeCountry(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toUpperCase();
  if (value.length === 0 || value.length > 3) return null;
  const mapped = COUNTRY_ALIASES[value] ?? value;
  return COUNTRY.test(mapped) && mapped !== 'XX' ? mapped : null;
}

export function normalizeSubdivision(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toUpperCase().replace(/^[A-Z]{2}-/, '');
  return SUBDIVISION.test(value) ? value : null;
}

export function buildJurisdiction(country: string, subdivision: string | null): string {
  return subdivision ? `${country}-${subdivision}` : country;
}

function addressStrategy(
  source: 'billing_address' | 'shipping_address' | 'customer_declared',
  priority: number,
  confidence: JurisdictionConfidence,
  pick: (signals: TaxJurisdictionSignals) => { country?: string | null; subdivision?: string | null } | null | undefined,
): JurisdictionStrategy {
  return {
    source,
    priority,
    confidence,
    resolve(signals) {
      const raw = pick(signals);
      if (!raw) return null;
      const country = normalizeCountry(raw.country);
      if (!country) return null;
      const subdivision = normalizeSubdivision(raw.subdivision);
      return { country, subdivision, jurisdiction: buildJurisdiction(country, subdivision), source, confidence };
    },
  };
}

/** Default strategies, highest confidence and priority first. */
export function defaultJurisdictionStrategies(): JurisdictionStrategy[] {
  return [
    {
      source: 'tax_id',
      priority: 10,
      confidence: 'documented',
      resolve(signals) {
        const country = normalizeCountry(signals.taxId?.country);
        return country
          ? { country, subdivision: null, jurisdiction: country, source: 'tax_id', confidence: 'documented' }
          : null;
      },
    },
    addressStrategy('customer_declared', 20, 'declared', (signals) => signals.customerDeclared),
    addressStrategy('billing_address', 30, 'documented', (signals) => signals.billingAddress),
    addressStrategy('shipping_address', 40, 'documented', (signals) => signals.shippingAddress),
    {
      source: 'ip_geo',
      priority: 50,
      confidence: 'inferred',
      resolve(signals) {
        const country = normalizeCountry(signals.ipGeo?.country);
        return country
          ? { country, subdivision: null, jurisdiction: country, source: 'ip_geo', confidence: 'inferred' }
          : null;
      },
    },
  ];
}

export type TaxJurisdictionEventName =
  | 'tax_jurisdiction.normalized'
  | 'tax_jurisdiction.unresolved'
  | 'tax_jurisdiction.strategy_rejected';

export interface TaxJurisdictionEvent {
  name: TaxJurisdictionEventName;
  eventId?: string;
  paymentId?: string;
  source?: JurisdictionSource;
  jurisdiction?: string;
  reason?: string;
}

export interface TaxJurisdictionEvents {
  emit(event: TaxJurisdictionEvent): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createTaxJurisdictionEvents(
  write: (line: string) => void = (line) => console.info(line),
): TaxJurisdictionEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const key = event.reason ? `${event.name}.${event.reason}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'tax-jurisdiction-mapping', event: name, ...fields }));
      } catch {
        // Observability must never break event processing.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

export class TaxJurisdictionResolver {
  private readonly strategies: JurisdictionStrategy[] = [];

  constructor(strategies: readonly JurisdictionStrategy[] = defaultJurisdictionStrategies()) {
    for (const strategy of strategies) this.register(strategy);
  }

  /** Add or replace a strategy for the same source. */
  register(strategy: JurisdictionStrategy): this {
    if (!strategy || typeof strategy.source !== 'string' || strategy.source.length === 0) {
      throw new TaxJurisdictionError('INVALID_SIGNAL', 'strategy source must be a non-empty string');
    }
    if (typeof strategy.resolve !== 'function' || !Number.isFinite(strategy.priority)) {
      throw new TaxJurisdictionError('INVALID_SIGNAL', 'strategy needs a resolve function and numeric priority');
    }
    const index = this.strategies.findIndex((existing) => existing.source === strategy.source);
    if (index >= 0) this.strategies.splice(index, 1);
    this.strategies.push(strategy);
    this.strategies.sort((a, b) => a.priority - b.priority);
    return this;
  }

  sources(): JurisdictionSource[] {
    return this.strategies.map((strategy) => strategy.source);
  }

  resolve(signals: TaxJurisdictionSignals): NormalizedJurisdiction | null {
    if (typeof signals !== 'object' || signals === null || Array.isArray(signals)) {
      throw new TaxJurisdictionError('INVALID_SIGNAL', 'signals must be an object');
    }
    for (const strategy of this.strategies) {
      const result = strategy.resolve(signals);
      if (!result) continue;
      // A custom strategy can still return a raw value: normalise it again.
      const country = normalizeCountry(result.country);
      if (!country) continue;
      const subdivision = normalizeSubdivision(result.subdivision);
      return {
        country,
        subdivision,
        jurisdiction: buildJurisdiction(country, subdivision),
        source: strategy.source,
        confidence: strategy.confidence,
      };
    }
    return null;
  }
}

export interface NormalizeTaxJurisdictionInput {
  eventId?: string;
  paymentId: string;
  signals: TaxJurisdictionSignals;
}

export interface NormalizeTaxJurisdictionResult {
  eventId?: string;
  paymentId: string;
  resolved: boolean;
  jurisdiction: NormalizedJurisdiction | null;
  tried: JurisdictionSource[];
}

/**
 * Resolve the jurisdiction for a payment event and emit observability events.
 * Returns a result instead of throwing when no strategy matches, so callers
 * can route the payment for review.
 */
export function normalizeTaxJurisdictionForEvent(
  input: NormalizeTaxJurisdictionInput,
  deps: { resolver?: TaxJurisdictionResolver; events?: TaxJurisdictionEvents } = {},
): NormalizeTaxJurisdictionResult {
  if (!input || typeof input.paymentId !== 'string' || input.paymentId.length === 0 || input.paymentId.length > 128) {
    throw new TaxJurisdictionError('INVALID_SIGNAL', 'paymentId is required');
  }
  const resolver = deps.resolver ?? new TaxJurisdictionResolver();
  const events = deps.events ?? createTaxJurisdictionEvents();
  const tried = resolver.sources();

  let jurisdiction: NormalizedJurisdiction | null;
  try {
    jurisdiction = resolver.resolve(input.signals);
  } catch (err) {
    events.emit({ name: 'tax_jurisdiction.strategy_rejected', eventId: input.eventId, paymentId: input.paymentId, reason: 'invalid_signals' });
    throw err;
  }

  if (!jurisdiction) {
    events.emit({ name: 'tax_jurisdiction.unresolved', eventId: input.eventId, paymentId: input.paymentId, reason: 'no_signal' });
    return { eventId: input.eventId, paymentId: input.paymentId, resolved: false, jurisdiction: null, tried };
  }

  events.emit({
    name: 'tax_jurisdiction.normalized',
    eventId: input.eventId,
    paymentId: input.paymentId,
    source: jurisdiction.source,
    jurisdiction: jurisdiction.jurisdiction,
  });
  return { eventId: input.eventId, paymentId: input.paymentId, resolved: true, jurisdiction, tried };
}
