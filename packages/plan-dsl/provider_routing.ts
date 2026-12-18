/**
 * Provider routing plans with scoped providers and abuse-report intake (#1833).
 *
 * A routing plan is a small line-based DSL an operator publishes per tenant:
 *
 *   # INR goes to the Indian rails, largest first
 *   route currency=INR -> instamojo, razorpay
 *   route network=stellar currency=USDC|XLM max_amount=50000000 -> soroban
 *   route network=ethereum|polygon|base -> evm
 *   default -> credit
 *
 * Hardening:
 *   - Scope. A plan may only name providers the tenant is entitled to
 *     (`RoutingScope.allowedProviders`); anything else is rejected with the
 *     line number. A plan cannot smuggle traffic to an unvetted provider.
 *   - Hostile input. The source, rule count, conditions, alternatives and
 *     identifiers are all bounded; unknown keys, duplicate keys, a missing or
 *     misplaced `default` and malformed lines are parse errors, never guesses.
 *   - Abuse reports. Operators report a provider for a tenant through
 *     `AbuseReportIntake`. The reporter comes from the authenticated session,
 *     not the body. Reports are validated, rate-limited per reporter,
 *     deduplicated per reporter and provider, and bounded per tenant. A
 *     provider is quarantined for that tenant only once enough *distinct*
 *     reporters report it inside the window, so one account cannot take a
 *     provider offline, and one tenant's reports never affect another tenant.
 *   - Routing skips quarantined providers and falls through to the next
 *     matching rule; if nothing is left it fails closed (`ROUTE_UNAVAILABLE`).
 *
 * Every decision is emitted as a `provider_routing.*` event with counters.
 */

// ---------------------------------------------------------------------------
// Limits and vocabulary
// ---------------------------------------------------------------------------

export const MAX_PLAN_BYTES = 8 * 1024;
export const MAX_RULES = 64;
export const MAX_CONDITIONS_PER_RULE = 8;
export const MAX_ALTERNATIVES = 8;
export const MAX_PROVIDERS_PER_RULE = 4;

const IDENTIFIER = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CODE = /^[A-Z0-9]{2,12}$/;
const AMOUNT = /^(0|[1-9][0-9]{0,18})$/;
const TENANT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PRINCIPAL = /^[A-Za-z0-9][A-Za-z0-9:@._-]{0,127}$/;
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

const STRING_KEYS = {
  network: IDENTIFIER,
  currency: CODE,
  token: CODE,
  merchant_tier: IDENTIFIER,
  region: IDENTIFIER,
} as const;
const AMOUNT_KEYS = ['min_amount', 'max_amount'] as const;

type StringKey = keyof typeof STRING_KEYS;
type AmountKey = (typeof AMOUNT_KEYS)[number];

export interface RoutingRule {
  line: number;
  match: Partial<Record<StringKey, readonly string[]>> & Partial<Record<AmountKey, bigint>>;
  providers: readonly string[];
}

export interface RoutingPlan {
  tenantId: string;
  rules: readonly RoutingRule[];
  defaultProviders: readonly string[];
}

export interface RoutingScope {
  tenantId: string;
  allowedProviders: ReadonlySet<string>;
}

export type ProviderRoutingErrorCode =
  | 'PLAN_TOO_LARGE'
  | 'PLAN_SYNTAX'
  | 'PROVIDER_OUT_OF_SCOPE'
  | 'INVALID_SCOPE'
  | 'INVALID_PAYMENT'
  | 'ROUTE_UNAVAILABLE'
  | 'INVALID_REPORT'
  | 'RATE_LIMITED';

export class ProviderRoutingError extends Error {
  readonly code: ProviderRoutingErrorCode;
  /** 1-based source line for plan errors. */
  readonly line?: number;

  constructor(code: ProviderRoutingErrorCode, message: string, line?: number) {
    super(line === undefined ? message : `line ${line}: ${message}`);
    this.name = 'ProviderRoutingError';
    this.code = code;
    this.line = line;
  }
}

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

export type ProviderRoutingEventName =
  | 'provider_routing.plan_accepted'
  | 'provider_routing.plan_rejected'
  | 'provider_routing.route_resolved'
  | 'provider_routing.route_unavailable'
  | 'provider_routing.report_accepted'
  | 'provider_routing.report_duplicate'
  | 'provider_routing.report_rejected'
  | 'provider_routing.provider_quarantined';

export interface ProviderRoutingEvent {
  name: ProviderRoutingEventName;
  tenantId?: string;
  providerId?: string;
  reporterId?: string;
  reason?: string;
}

export interface ProviderRoutingEvents {
  emit(event: ProviderRoutingEvent): void;
  snapshot(): Readonly<Record<string, number>>;
}

/** JSON-line logger plus counters keyed by event name and reason. */
export function createProviderRoutingEvents(
  write: (line: string) => void = (line) => console.info(line),
): ProviderRoutingEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const key = event.reason ? `${event.name}.${event.reason}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'provider-routing', event: name, ...fields }));
      } catch {
        // Observability never breaks routing.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

const silentEvents: ProviderRoutingEvents = { emit: () => {}, snapshot: () => ({}) };

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export function createRoutingScope(tenantId: string, providers: Iterable<string>): RoutingScope {
  if (typeof tenantId !== 'string' || !TENANT.test(tenantId)) {
    throw new ProviderRoutingError('INVALID_SCOPE', 'tenantId is not a valid tenant id');
  }
  const allowed = new Set<string>();
  for (const provider of providers) {
    if (!IDENTIFIER.test(provider)) throw new ProviderRoutingError('INVALID_SCOPE', `invalid provider id: ${provider}`);
    allowed.add(provider);
  }
  if (allowed.size === 0) throw new ProviderRoutingError('INVALID_SCOPE', 'scope must allow at least one provider');
  return { tenantId, allowedProviders: allowed };
}

function syntax(line: number, message: string): never {
  throw new ProviderRoutingError('PLAN_SYNTAX', message, line);
}

function parseProviders(text: string, line: number, scope: RoutingScope): string[] {
  const providers = text.split(',').map((p) => p.trim());
  if (providers.length === 0 || providers.length > MAX_PROVIDERS_PER_RULE) {
    syntax(line, `a rule names 1-${MAX_PROVIDERS_PER_RULE} providers`);
  }
  const seen = new Set<string>();
  for (const provider of providers) {
    if (!IDENTIFIER.test(provider)) syntax(line, `invalid provider id "${provider.slice(0, 32)}"`);
    if (seen.has(provider)) syntax(line, `provider "${provider}" is listed twice`);
    if (!scope.allowedProviders.has(provider)) {
      throw new ProviderRoutingError('PROVIDER_OUT_OF_SCOPE', `provider "${provider}" is not allowed for this tenant`, line);
    }
    seen.add(provider);
  }
  return providers;
}

function parseCondition(token: string, line: number, match: RoutingRule['match']): void {
  const eq = token.indexOf('=');
  if (eq <= 0) syntax(line, `expected key=value, got "${token.slice(0, 32)}"`);
  const key = token.slice(0, eq);
  const value = token.slice(eq + 1);
  if (Object.prototype.hasOwnProperty.call(match, key)) syntax(line, `condition "${key}" appears twice`);

  if (Object.prototype.hasOwnProperty.call(STRING_KEYS, key)) {
    const pattern = STRING_KEYS[key as StringKey];
    const values = value.split('|');
    if (values.length > MAX_ALTERNATIVES) syntax(line, `"${key}" allows at most ${MAX_ALTERNATIVES} alternatives`);
    for (const v of values) if (!pattern.test(v)) syntax(line, `invalid ${key} value "${v.slice(0, 32)}"`);
    if (new Set(values).size !== values.length) syntax(line, `"${key}" repeats a value`);
    match[key as StringKey] = values;
    return;
  }
  if ((AMOUNT_KEYS as readonly string[]).includes(key)) {
    if (!AMOUNT.test(value)) syntax(line, `${key} must be a non-negative integer in minor units`);
    match[key as AmountKey] = BigInt(value);
    return;
  }
  syntax(line, `unknown condition "${key.slice(0, 32)}"`);
}

/**
 * Parse a plan for one tenant. Throws `ProviderRoutingError` with the 1-based
 * line number for any syntax or scope violation.
 */
export function parseRoutingPlan(
  source: unknown,
  scope: RoutingScope,
  events: ProviderRoutingEvents = silentEvents,
): RoutingPlan {
  try {
    if (typeof source !== 'string') throw new ProviderRoutingError('PLAN_SYNTAX', 'plan source must be text');
    if (new TextEncoder().encode(source).byteLength > MAX_PLAN_BYTES) {
      throw new ProviderRoutingError('PLAN_TOO_LARGE', `plan exceeds ${MAX_PLAN_BYTES} bytes`);
    }

    const rules: RoutingRule[] = [];
    let defaultProviders: string[] | undefined;
    const lines = source.split(/\r?\n/);
    lines.forEach((raw, index) => {
      const line = index + 1;
      if (UNSAFE_TEXT.test(raw)) syntax(line, 'control characters are not allowed');
      const text = raw.replace(/#.*$/, '').trim();
      if (text === '') return;
      if (defaultProviders) syntax(line, '"default" must be the last rule');

      const arrow = text.indexOf('->');
      if (arrow === -1 || text.indexOf('->', arrow + 2) !== -1) syntax(line, 'expected exactly one "->"');
      const head = text.slice(0, arrow).trim().split(/\s+/);
      const providers = parseProviders(text.slice(arrow + 2), line, scope);

      if (head[0] === 'default' && head.length === 1) {
        defaultProviders = providers;
        return;
      }
      if (head[0] !== 'route') syntax(line, 'a rule starts with "route" or "default"');
      const conditions = head.slice(1);
      if (conditions.length === 0) syntax(line, 'a route needs at least one condition; use "default" for a catch-all');
      if (conditions.length > MAX_CONDITIONS_PER_RULE) syntax(line, `at most ${MAX_CONDITIONS_PER_RULE} conditions per rule`);
      const match: RoutingRule['match'] = {};
      for (const token of conditions) parseCondition(token, line, match);
      if (match.min_amount !== undefined && match.max_amount !== undefined && match.min_amount > match.max_amount) {
        syntax(line, 'min_amount is greater than max_amount');
      }
      rules.push({ line, match, providers });
      if (rules.length > MAX_RULES) syntax(line, `a plan has at most ${MAX_RULES} routes`);
    });

    if (!defaultProviders) {
      throw new ProviderRoutingError('PLAN_SYNTAX', 'a plan must end with a "default -> ..." rule');
    }
    const plan: RoutingPlan = { tenantId: scope.tenantId, rules, defaultProviders };
    events.emit({ name: 'provider_routing.plan_accepted', tenantId: scope.tenantId });
    return plan;
  } catch (error) {
    events.emit({
      name: 'provider_routing.plan_rejected',
      tenantId: scope.tenantId,
      reason: error instanceof ProviderRoutingError ? error.code : 'INTERNAL',
    });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export interface RoutablePayment {
  network: string;
  currency: string;
  token?: string;
  /** Amount in minor units. */
  amountMinor: bigint;
  merchantTier?: string;
  region?: string;
}

export interface QuarantineView {
  isQuarantined(tenantId: string, providerId: string): boolean;
}

export interface RouteResolution {
  providers: string[];
  /** Source line of the rule that matched, or `default`. */
  rule: number | 'default';
  /** Providers dropped because they are quarantined for this tenant. */
  skipped: string[];
}

function matches(rule: RoutingRule, payment: RoutablePayment): boolean {
  const { match } = rule;
  const fields: Record<StringKey, string | undefined> = {
    network: payment.network,
    currency: payment.currency,
    token: payment.token,
    merchant_tier: payment.merchantTier,
    region: payment.region,
  };
  for (const key of Object.keys(STRING_KEYS) as StringKey[]) {
    const allowed = match[key];
    if (allowed && (fields[key] === undefined || !allowed.includes(fields[key] as string))) return false;
  }
  if (match.min_amount !== undefined && payment.amountMinor < match.min_amount) return false;
  if (match.max_amount !== undefined && payment.amountMinor > match.max_amount) return false;
  return true;
}

/**
 * Pick the providers for a payment: the first matching rule that still has a
 * provider outside quarantine, then `default`. Fails closed when every
 * candidate is quarantined.
 */
export function resolveProviders(
  plan: RoutingPlan,
  payment: RoutablePayment,
  quarantine: QuarantineView,
  events: ProviderRoutingEvents = silentEvents,
): RouteResolution {
  if (
    typeof payment !== 'object' ||
    payment === null ||
    typeof payment.amountMinor !== 'bigint' ||
    payment.amountMinor < 0n ||
    typeof payment.network !== 'string' ||
    typeof payment.currency !== 'string'
  ) {
    throw new ProviderRoutingError('INVALID_PAYMENT', 'payment needs network, currency and a non-negative amountMinor');
  }

  const skipped = new Set<string>();
  const candidates: Array<{ rule: number | 'default'; providers: readonly string[] }> = [
    ...plan.rules.filter((rule) => matches(rule, payment)).map((rule) => ({ rule: rule.line, providers: rule.providers })),
    { rule: 'default', providers: plan.defaultProviders },
  ];
  for (const candidate of candidates) {
    const usable = candidate.providers.filter((provider) => {
      const blocked = quarantine.isQuarantined(plan.tenantId, provider);
      if (blocked) skipped.add(provider);
      return !blocked;
    });
    if (usable.length > 0) {
      events.emit({
        name: 'provider_routing.route_resolved',
        tenantId: plan.tenantId,
        providerId: usable[0],
        ...(skipped.size ? { reason: 'quarantine_skipped' } : {}),
      });
      return { providers: usable, rule: candidate.rule, skipped: [...skipped] };
    }
  }
  events.emit({ name: 'provider_routing.route_unavailable', tenantId: plan.tenantId, reason: 'all_quarantined' });
  throw new ProviderRoutingError('ROUTE_UNAVAILABLE', 'every provider for this payment is quarantined');
}

// ---------------------------------------------------------------------------
// Abuse-report intake
// ---------------------------------------------------------------------------

export const ABUSE_CATEGORIES = ['fraud', 'phishing', 'chargeback_abuse', 'sanctions', 'malware', 'other'] as const;
export type AbuseCategory = (typeof ABUSE_CATEGORIES)[number];

export interface AbuseReport {
  reportId: string;
  tenantId: string;
  providerId: string;
  reporterId: string;
  category: AbuseCategory;
  description: string;
  evidenceUrls: string[];
  receivedAt: number;
}

export interface AbuseIntakeOptions {
  now?: () => number;
  /** Distinct reporters needed inside the window to quarantine. Default 3. */
  quarantineThreshold?: number;
  /** Window over which reports count toward quarantine. Default 24 h. */
  windowMs?: number;
  /** How long a quarantine lasts. Default 72 h. */
  quarantineMs?: number;
  /** Reports one reporter may file per hour. Default 10. */
  reportsPerReporterPerHour?: number;
  /** Reports kept per tenant; the oldest are dropped. Default 1000. */
  maxReportsPerTenant?: number;
  events?: ProviderRoutingEvents;
  newId?: () => string;
}

export interface SubmitResult {
  status: 'accepted' | 'duplicate';
  reportId: string;
  quarantined: boolean;
}

const MAX_DESCRIPTION = 2000;
const MAX_EVIDENCE = 5;
const MAX_URL = 512;
const REPORT_KEYS = new Set(['providerId', 'category', 'description', 'evidenceUrls']);
const HOUR = 60 * 60 * 1000;

function parseEvidence(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_EVIDENCE) {
    throw new ProviderRoutingError('INVALID_REPORT', `evidenceUrls must be a list of at most ${MAX_EVIDENCE} URLs`);
  }
  return value.map((entry) => {
    if (typeof entry !== 'string' || entry.length > MAX_URL) {
      throw new ProviderRoutingError('INVALID_REPORT', 'evidence URL is too long or not text');
    }
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new ProviderRoutingError('INVALID_REPORT', 'evidence must be absolute URLs');
    }
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new ProviderRoutingError('INVALID_REPORT', 'evidence URLs must be https without credentials');
    }
    return url.toString();
  });
}

/**
 * Intake for provider abuse reports. Process-local; a multi-instance
 * deployment backs the same interface with a shared store.
 */
export class AbuseReportIntake implements QuarantineView {
  private readonly now: () => number;
  private readonly threshold: number;
  private readonly windowMs: number;
  private readonly quarantineMs: number;
  private readonly perHour: number;
  private readonly maxPerTenant: number;
  private readonly events: ProviderRoutingEvents;
  private readonly newId: () => string;
  private readonly reports = new Map<string, AbuseReport[]>();
  private readonly reporterLog = new Map<string, number[]>();
  private readonly quarantined = new Map<string, number>();

  constructor(
    private readonly scopes: (tenantId: string) => RoutingScope | undefined,
    options: AbuseIntakeOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.threshold = Math.max(2, options.quarantineThreshold ?? 3);
    this.windowMs = options.windowMs ?? 24 * HOUR;
    this.quarantineMs = options.quarantineMs ?? 72 * HOUR;
    this.perHour = options.reportsPerReporterPerHour ?? 10;
    this.maxPerTenant = options.maxReportsPerTenant ?? 1000;
    this.events = options.events ?? silentEvents;
    this.newId = options.newId ?? (() => globalThis.crypto.randomUUID());
  }

  /**
   * File a report. `reporterId` and `tenantId` come from the authenticated
   * session; the body only says *what* is reported.
   */
  submit(body: unknown, context: { reporterId: string; tenantId: string }): SubmitResult {
    const { reporterId, tenantId } = context;
    try {
      if (!PRINCIPAL.test(reporterId)) throw new ProviderRoutingError('INVALID_REPORT', 'reporter is not authenticated');
      const scope = TENANT.test(tenantId) ? this.scopes(tenantId) : undefined;
      if (!scope) throw new ProviderRoutingError('INVALID_SCOPE', 'unknown tenant');
      const report = this.parse(body, scope);
      const now = this.now();
      this.enforceRate(reporterId, now);

      const tenantReports = this.prune(tenantId, now);
      const existing = tenantReports.find(
        (r) => r.reporterId === reporterId && r.providerId === report.providerId,
      );
      if (existing) {
        this.events.emit({ name: 'provider_routing.report_duplicate', tenantId, providerId: report.providerId, reporterId });
        return { status: 'duplicate', reportId: existing.reportId, quarantined: this.isQuarantined(tenantId, report.providerId) };
      }

      const stored: AbuseReport = { ...report, reportId: this.newId(), tenantId, reporterId, receivedAt: now };
      tenantReports.push(stored);
      if (tenantReports.length > this.maxPerTenant) tenantReports.splice(0, tenantReports.length - this.maxPerTenant);
      this.events.emit({
        name: 'provider_routing.report_accepted',
        tenantId,
        providerId: stored.providerId,
        reporterId,
        reason: stored.category,
      });

      const reporters = new Set(
        tenantReports.filter((r) => r.providerId === stored.providerId).map((r) => r.reporterId),
      );
      const key = `${tenantId}\u0000${stored.providerId}`;
      if (reporters.size >= this.threshold && !this.isQuarantined(tenantId, stored.providerId)) {
        this.quarantined.set(key, now + this.quarantineMs);
        this.events.emit({
          name: 'provider_routing.provider_quarantined',
          tenantId,
          providerId: stored.providerId,
          reason: `${reporters.size}_reporters`,
        });
      }
      return { status: 'accepted', reportId: stored.reportId, quarantined: this.isQuarantined(tenantId, stored.providerId) };
    } catch (error) {
      this.events.emit({
        name: 'provider_routing.report_rejected',
        tenantId,
        reporterId,
        reason: error instanceof ProviderRoutingError ? error.code : 'INTERNAL',
      });
      throw error;
    }
  }

  isQuarantined(tenantId: string, providerId: string): boolean {
    const key = `${tenantId}\u0000${providerId}`;
    const until = this.quarantined.get(key);
    if (until === undefined) return false;
    if (until <= this.now()) {
      this.quarantined.delete(key);
      return false;
    }
    return true;
  }

  /** Lift a quarantine early, e.g. after review. */
  release(tenantId: string, providerId: string): boolean {
    return this.quarantined.delete(`${tenantId}\u0000${providerId}`);
  }

  reportsFor(tenantId: string): readonly AbuseReport[] {
    return this.prune(tenantId, this.now()).slice();
  }

  private parse(
    body: unknown,
    scope: RoutingScope,
  ): Pick<AbuseReport, 'providerId' | 'category' | 'description' | 'evidenceUrls'> {
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new ProviderRoutingError('INVALID_REPORT', 'report must be an object');
    }
    const record = body as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!REPORT_KEYS.has(key)) throw new ProviderRoutingError('INVALID_REPORT', `unexpected field: ${key.slice(0, 32)}`);
    }
    const { providerId, category, description } = record;
    if (typeof providerId !== 'string' || !IDENTIFIER.test(providerId)) {
      throw new ProviderRoutingError('INVALID_REPORT', 'providerId is invalid');
    }
    // Only providers the tenant routes to can be reported, so the intake
    // cannot be used to fill storage with made-up provider ids.
    if (!scope.allowedProviders.has(providerId)) {
      throw new ProviderRoutingError('PROVIDER_OUT_OF_SCOPE', `provider "${providerId}" is not in this tenant's scope`);
    }
    if (typeof category !== 'string' || !(ABUSE_CATEGORIES as readonly string[]).includes(category)) {
      throw new ProviderRoutingError('INVALID_REPORT', `category must be one of ${ABUSE_CATEGORIES.join(', ')}`);
    }
    if (
      typeof description !== 'string' ||
      description.trim().length < 10 ||
      description.length > MAX_DESCRIPTION ||
      UNSAFE_TEXT.test(description)
    ) {
      throw new ProviderRoutingError('INVALID_REPORT', `description must be 10-${MAX_DESCRIPTION} printable characters`);
    }
    return {
      providerId,
      category: category as AbuseCategory,
      description: description.trim(),
      evidenceUrls: parseEvidence(record.evidenceUrls),
    };
  }

  private enforceRate(reporterId: string, now: number): void {
    const recent = (this.reporterLog.get(reporterId) ?? []).filter((t) => t > now - HOUR);
    if (recent.length >= this.perHour) {
      this.reporterLog.set(reporterId, recent);
      throw new ProviderRoutingError('RATE_LIMITED', 'too many abuse reports; try again later');
    }
    recent.push(now);
    this.reporterLog.set(reporterId, recent);
  }

  private prune(tenantId: string, now: number): AbuseReport[] {
    const kept = (this.reports.get(tenantId) ?? []).filter((r) => r.receivedAt > now - this.windowMs);
    this.reports.set(tenantId, kept);
    return kept;
  }
}

export const PROVIDER_ROUTING_HTTP_STATUS: Record<ProviderRoutingErrorCode, number> = {
  PLAN_TOO_LARGE: 413,
  PLAN_SYNTAX: 400,
  PROVIDER_OUT_OF_SCOPE: 403,
  INVALID_SCOPE: 404,
  INVALID_PAYMENT: 400,
  ROUTE_UNAVAILABLE: 503,
  INVALID_REPORT: 400,
  RATE_LIMITED: 429,
};
