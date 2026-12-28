/**
 * AML screening result event engine with per-region routing (#1723).
 *
 * Routes AML screening requests to region-specific compliance providers while
 * enforcing data-residency constraints, deterministic idempotency, regional
 * risk-score thresholds, and structured observability (logs, metrics, traces).
 */
import { createHash, randomUUID } from 'node:crypto';

export type RegionCode = 'US' | 'EU' | 'UK' | 'APAC' | 'LATAM' | 'GLOBAL';

export type RegulatoryRegime = 'FINCEN' | 'AMLD6' | 'FCA' | 'MAS' | 'FATF';

export type AmlDecision = 'clear' | 'manual_review' | 'blocked';

export type ProviderHealth = 'healthy' | 'degraded' | 'offline';

export type WatchlistSource =
  | 'OFAC'
  | 'EU_SANCTIONS'
  | 'UK_HMT'
  | 'UN_CONSOLIDATED'
  | 'PEP'
  | 'ADVERSE_MEDIA';

export const SUPPORTED_REGIONS: readonly RegionCode[] = [
  'US',
  'EU',
  'UK',
  'APAC',
  'LATAM',
  'GLOBAL',
] as const;

const COUNTRY_TO_REGION: Readonly<Record<string, RegionCode>> = {
  US: 'US',
  CA: 'US',
  GB: 'UK',
  UK: 'UK',
  DE: 'EU',
  FR: 'EU',
  NL: 'EU',
  ES: 'EU',
  IT: 'EU',
  IE: 'EU',
  SE: 'EU',
  PL: 'EU',
  BE: 'EU',
  AT: 'EU',
  PT: 'EU',
  FI: 'EU',
  DK: 'EU',
  SG: 'APAC',
  JP: 'APAC',
  KR: 'APAC',
  AU: 'APAC',
  NZ: 'APAC',
  HK: 'APAC',
  IN: 'APAC',
  BR: 'LATAM',
  MX: 'LATAM',
  AR: 'LATAM',
  CL: 'LATAM',
  CO: 'LATAM',
};

const STRICT_SANCTION_LISTS: ReadonlySet<WatchlistSource> = new Set([
  'OFAC',
  'EU_SANCTIONS',
  'UK_HMT',
  'UN_CONSOLIDATED',
]);

const TENANT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SUBJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const COUNTRY_CODE_PATTERN = /^[A-Z]{2}$/;
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;

export type AmlScreeningErrorCode =
  | 'INVALID_INPUT'
  | 'UNSUPPORTED_REGION'
  | 'REGION_ROUTE_UNAVAILABLE'
  | 'RESIDENCY_VIOLATION'
  | 'DUPLICATE_SCREENING_CONFLICT'
  | 'TENANT_MISMATCH'
  | 'SCREENING_NOT_FOUND'
  | 'PROVIDER_FAILED';

export class AmlScreeningError extends Error {
  readonly code: AmlScreeningErrorCode;

  constructor(code: AmlScreeningErrorCode, message: string) {
    super(message);
    this.name = 'AmlScreeningError';
    this.code = code;
  }
}

export const AML_SCREENING_HTTP_STATUS: Readonly<Record<AmlScreeningErrorCode, number>> = {
  INVALID_INPUT: 400,
  UNSUPPORTED_REGION: 400,
  REGION_ROUTE_UNAVAILABLE: 503,
  RESIDENCY_VIOLATION: 403,
  DUPLICATE_SCREENING_CONFLICT: 409,
  TENANT_MISMATCH: 403,
  SCREENING_NOT_FOUND: 404,
  PROVIDER_FAILED: 502,
};

export interface RegionProviderTarget {
  providerId: string;
  endpoint: string;
  region: RegionCode;
  health: ProviderHealth;
  timeoutMs: number;
}

export interface RegionRouteConfig {
  region: RegionCode;
  regime: RegulatoryRegime;
  primary: RegionProviderTarget;
  fallbacks: RegionProviderTarget[];
  /** When false, cross-region failover is rejected to preserve data residency. */
  allowCrossRegionFallback: boolean;
  /** Risk score (0-100) at or above which screening requires manual review. */
  reviewThreshold: number;
  /** Risk score (0-100) at or above which screening is automatically blocked. */
  blockThreshold: number;
}

export interface AmlScreeningInput {
  tenantId: string;
  subjectId: string;
  idempotencyKey: string;
  /** Optional explicit region; otherwise derived from countryCode. */
  region?: RegionCode;
  /** ISO-3166-1 alpha-2 country code (e.g. "DE", "US", "SG"). */
  countryCode: string;
  amountMinor?: number;
  currency?: string;
  metadata?: Record<string, string>;
}

export interface AmlProviderResponse {
  riskScore: number;
  matchedLists: WatchlistSource[];
  providerReference: string;
  latencyMs: number;
}

export interface AmlProviderAttempt {
  providerId: string;
  region: RegionCode;
  status: 'succeeded' | 'failed' | 'skipped_unhealthy' | 'skipped_residency';
  reason?: string;
}

export type AmlProviderExecutor = (
  target: RegionProviderTarget,
  request: {
    tenantId: string;
    subjectId: string;
    countryCode: string;
    region: RegionCode;
    regime: RegulatoryRegime;
    amountMinor?: number;
    currency?: string;
  },
) => Promise<AmlProviderResponse>;

export interface AmlScreeningResultEvent {
  eventType: 'aml.screening.result';
  screeningId: string;
  tenantId: string;
  /** SHA-256 digest of subjectId so event logs and streams avoid raw PII. */
  subjectHash: string;
  idempotencyKey: string;
  payloadDigest: string;
  countryCode: string;
  requestedRegion: RegionCode;
  routedRegion: RegionCode;
  regime: RegulatoryRegime;
  providerId: string;
  providerReference: string;
  decision: AmlDecision;
  riskScore: number;
  matchedLists: WatchlistSource[];
  residencyEnforced: boolean;
  fallbackUsed: boolean;
  attempts: AmlProviderAttempt[];
  latencyMs: number;
  occurredAt: string;
  traceId?: string;
  requestId?: string;
}

export interface AmlScreeningResultResponse {
  event: AmlScreeningResultEvent;
  replayed: boolean;
}

export interface AmlCorrelationContext {
  traceId?: string;
  requestId?: string;
}

export interface AmlScreeningStore {
  getById(screeningId: string): Promise<AmlScreeningResultEvent | null>;
  getByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<AmlScreeningResultEvent | null>;
  save(event: AmlScreeningResultEvent): Promise<void>;
  listByTenant(
    tenantId: string,
    filter?: { region?: RegionCode; decision?: AmlDecision; limit?: number },
  ): Promise<AmlScreeningResultEvent[]>;
}

export class InMemoryAmlScreeningStore implements AmlScreeningStore {
  private readonly byId = new Map<string, AmlScreeningResultEvent>();
  private readonly byIdempotency = new Map<string, string>();

  async getById(screeningId: string): Promise<AmlScreeningResultEvent | null> {
    const found = this.byId.get(screeningId);
    return found ? cloneEvent(found) : null;
  }

  async getByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<AmlScreeningResultEvent | null> {
    const id = this.byIdempotency.get(`${tenantId}:${idempotencyKey}`);
    if (!id) return null;
    return this.getById(id);
  }

  async save(event: AmlScreeningResultEvent): Promise<void> {
    const copy = cloneEvent(event);
    this.byId.set(copy.screeningId, copy);
    this.byIdempotency.set(`${copy.tenantId}:${copy.idempotencyKey}`, copy.screeningId);
  }

  async listByTenant(
    tenantId: string,
    filter: { region?: RegionCode; decision?: AmlDecision; limit?: number } = {},
  ): Promise<AmlScreeningResultEvent[]> {
    const results: AmlScreeningResultEvent[] = [];
    for (const event of this.byId.values()) {
      if (event.tenantId !== tenantId) continue;
      if (filter.region && event.routedRegion !== filter.region) continue;
      if (filter.decision && event.decision !== filter.decision) continue;
      results.push(cloneEvent(event));
    }
    results.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
    const limit = filter.limit !== undefined ? Math.max(1, Math.min(200, filter.limit)) : 50;
    return results.slice(0, limit);
  }
}

export type AmlObservabilityEventName =
  | 'aml_screening.routed'
  | 'aml_screening.completed'
  | 'aml_screening.replayed'
  | 'aml_screening.fallback'
  | 'aml_screening.rejected'
  | 'aml_screening.route_updated';

export interface AmlObservabilityLogEntry {
  name: AmlObservabilityEventName;
  timestamp: string;
  tenantId?: string;
  screeningId?: string;
  region?: RegionCode;
  providerId?: string;
  decision?: AmlDecision;
  reason?: string;
  traceId?: string;
  requestId?: string;
}

export interface AmlScreeningMetricsSnapshot {
  screenedTotal: number;
  replayedTotal: number;
  fallbackTotal: number;
  rejectedTotal: number;
  providerFailureTotal: number;
  decisions: Record<AmlDecision, number>;
  routedByRegion: Record<RegionCode, number>;
}

export interface AmlScreeningObservability {
  emit(entry: Omit<AmlObservabilityLogEntry, 'timestamp'>): void;
  recordCompletion(event: AmlScreeningResultEvent): void;
  recordReplay(): void;
  recordProviderFailure(): void;
  recordRejection(): void;
  getMetrics(): AmlScreeningMetricsSnapshot;
  getLogs(): readonly AmlObservabilityLogEntry[];
}

export function createAmlScreeningObservability(
  sink?: (entry: AmlObservabilityLogEntry) => void,
  now: () => number = () => Date.now(),
): AmlScreeningObservability {
  const logs: AmlObservabilityLogEntry[] = [];
  const metrics: AmlScreeningMetricsSnapshot = {
    screenedTotal: 0,
    replayedTotal: 0,
    fallbackTotal: 0,
    rejectedTotal: 0,
    providerFailureTotal: 0,
    decisions: { clear: 0, manual_review: 0, blocked: 0 },
    routedByRegion: { US: 0, EU: 0, UK: 0, APAC: 0, LATAM: 0, GLOBAL: 0 },
  };

  return {
    emit(entry) {
      const full: AmlObservabilityLogEntry = {
        ...entry,
        timestamp: new Date(now()).toISOString(),
      };
      logs.push(full);
      sink?.(full);
    },
    recordCompletion(event) {
      metrics.screenedTotal += 1;
      metrics.decisions[event.decision] += 1;
      metrics.routedByRegion[event.routedRegion] += 1;
      if (event.fallbackUsed) metrics.fallbackTotal += 1;
    },
    recordReplay() {
      metrics.replayedTotal += 1;
    },
    recordProviderFailure() {
      metrics.providerFailureTotal += 1;
    },
    recordRejection() {
      metrics.rejectedTotal += 1;
    },
    getMetrics() {
      return {
        ...metrics,
        decisions: { ...metrics.decisions },
        routedByRegion: { ...metrics.routedByRegion },
      };
    },
    getLogs() {
      return logs.slice();
    },
  };
}

export function createDefaultRegionRoutes(): Map<RegionCode, RegionRouteConfig> {
  const configs: RegionRouteConfig[] = [
    {
      region: 'US',
      regime: 'FINCEN',
      primary: {
        providerId: 'us-fincen-primary',
        endpoint: 'https://aml-us.internal/v1/screen',
        region: 'US',
        health: 'healthy',
        timeoutMs: 2500,
      },
      fallbacks: [
        {
          providerId: 'us-fincen-secondary',
          endpoint: 'https://aml-us-dr.internal/v1/screen',
          region: 'US',
          health: 'healthy',
          timeoutMs: 3000,
        },
      ],
      allowCrossRegionFallback: false,
      reviewThreshold: 55,
      blockThreshold: 85,
    },
    {
      region: 'EU',
      regime: 'AMLD6',
      primary: {
        providerId: 'eu-amld6-primary',
        endpoint: 'https://aml-eu.internal/v1/screen',
        region: 'EU',
        health: 'healthy',
        timeoutMs: 2500,
      },
      fallbacks: [
        {
          providerId: 'eu-amld6-secondary',
          endpoint: 'https://aml-eu-dr.internal/v1/screen',
          region: 'EU',
          health: 'healthy',
          timeoutMs: 3000,
        },
      ],
      allowCrossRegionFallback: false,
      reviewThreshold: 45,
      blockThreshold: 75,
    },
    {
      region: 'UK',
      regime: 'FCA',
      primary: {
        providerId: 'uk-fca-primary',
        endpoint: 'https://aml-uk.internal/v1/screen',
        region: 'UK',
        health: 'healthy',
        timeoutMs: 2500,
      },
      fallbacks: [
        {
          providerId: 'uk-fca-secondary',
          endpoint: 'https://aml-uk-dr.internal/v1/screen',
          region: 'UK',
          health: 'healthy',
          timeoutMs: 3000,
        },
      ],
      allowCrossRegionFallback: false,
      reviewThreshold: 45,
      blockThreshold: 75,
    },
    {
      region: 'APAC',
      regime: 'MAS',
      primary: {
        providerId: 'apac-mas-primary',
        endpoint: 'https://aml-apac.internal/v1/screen',
        region: 'APAC',
        health: 'healthy',
        timeoutMs: 2500,
      },
      fallbacks: [
        {
          providerId: 'global-fatf-fallback',
          endpoint: 'https://aml-global.internal/v1/screen',
          region: 'GLOBAL',
          health: 'healthy',
          timeoutMs: 3500,
        },
      ],
      allowCrossRegionFallback: true,
      reviewThreshold: 50,
      blockThreshold: 80,
    },
    {
      region: 'LATAM',
      regime: 'FATF',
      primary: {
        providerId: 'latam-fatf-primary',
        endpoint: 'https://aml-latam.internal/v1/screen',
        region: 'LATAM',
        health: 'healthy',
        timeoutMs: 3000,
      },
      fallbacks: [
        {
          providerId: 'global-fatf-fallback',
          endpoint: 'https://aml-global.internal/v1/screen',
          region: 'GLOBAL',
          health: 'healthy',
          timeoutMs: 3500,
        },
      ],
      allowCrossRegionFallback: true,
      reviewThreshold: 50,
      blockThreshold: 80,
    },
    {
      region: 'GLOBAL',
      regime: 'FATF',
      primary: {
        providerId: 'global-fatf-primary',
        endpoint: 'https://aml-global.internal/v1/screen',
        region: 'GLOBAL',
        health: 'healthy',
        timeoutMs: 3500,
      },
      fallbacks: [],
      allowCrossRegionFallback: true,
      reviewThreshold: 50,
      blockThreshold: 80,
    },
  ];
  return new Map(configs.map((cfg) => [cfg.region, cloneRouteConfig(cfg)]));
}

export function isSupportedRegion(value: unknown): value is RegionCode {
  return typeof value === 'string' && (SUPPORTED_REGIONS as readonly string[]).includes(value);
}

export function resolveRegionForCountry(countryCode: string): RegionCode {
  const normalized = countryCode.trim().toUpperCase();
  if (!COUNTRY_CODE_PATTERN.test(normalized)) {
    throw new AmlScreeningError('INVALID_INPUT', 'countryCode must be a 2-letter ISO-3166 alpha-2 code');
  }
  return COUNTRY_TO_REGION[normalized] ?? 'GLOBAL';
}

export function evaluateAmlDecision(
  riskScore: number,
  matchedLists: readonly WatchlistSource[],
  route: Pick<RegionRouteConfig, 'reviewThreshold' | 'blockThreshold'>,
): AmlDecision {
  if (!Number.isFinite(riskScore) || riskScore < 0 || riskScore > 100) {
    throw new AmlScreeningError('PROVIDER_FAILED', 'provider returned an out-of-range riskScore');
  }
  if (matchedLists.some((list) => STRICT_SANCTION_LISTS.has(list))) {
    return 'blocked';
  }
  if (riskScore >= route.blockThreshold) return 'blocked';
  if (riskScore >= route.reviewThreshold) return 'manual_review';
  return 'clear';
}

export function validateRegionRouteConfig(config: RegionRouteConfig): void {
  if (!isSupportedRegion(config.region)) {
    throw new AmlScreeningError('UNSUPPORTED_REGION', `region "${String(config.region)}" is not supported`);
  }
  if (
    !Number.isFinite(config.reviewThreshold) ||
    !Number.isFinite(config.blockThreshold) ||
    config.reviewThreshold < 0 ||
    config.blockThreshold > 100 ||
    config.reviewThreshold >= config.blockThreshold
  ) {
    throw new AmlScreeningError(
      'INVALID_INPUT',
      'thresholds must satisfy 0 <= reviewThreshold < blockThreshold <= 100',
    );
  }
  validateTarget(config.primary);
  if (!config.allowCrossRegionFallback && config.primary.region !== config.region) {
    throw new AmlScreeningError(
      'RESIDENCY_VIOLATION',
      `primary provider "${config.primary.providerId}" must reside in region ${config.region}`,
    );
  }
  for (const fb of config.fallbacks) {
    validateTarget(fb);
  }
}

function validateTarget(target: RegionProviderTarget): void {
  if (!PROVIDER_ID_PATTERN.test(target.providerId)) {
    throw new AmlScreeningError('INVALID_INPUT', `invalid providerId "${target.providerId}"`);
  }
  if (!isSupportedRegion(target.region)) {
    throw new AmlScreeningError('UNSUPPORTED_REGION', `unsupported target region "${String(target.region)}"`);
  }
  if (!/^https:\/\/[^\s/$.?#].[^\s]*$/i.test(target.endpoint)) {
    throw new AmlScreeningError('INVALID_INPUT', `provider endpoint must be a valid https URL`);
  }
  if (!Number.isFinite(target.timeoutMs) || target.timeoutMs < 100 || target.timeoutMs > 30_000) {
    throw new AmlScreeningError('INVALID_INPUT', 'timeoutMs must be between 100 and 30000');
  }
}

export function defaultDeterministicExecutor(): AmlProviderExecutor {
  return async (target, request) => {
    const hash = createHash('sha256')
      .update(`${target.region}:${request.tenantId}:${request.subjectId}:${request.countryCode}`)
      .digest();
    const riskScore = hash[0] % 40; // Deterministic low-risk baseline for local/default runs
    return {
      riskScore,
      matchedLists: [],
      providerReference: `${target.providerId}-${hash.subarray(0, 6).toString('hex')}`,
      latencyMs: 12,
    };
  };
}

export interface AmlScreeningRouterOptions {
  routes?: Map<RegionCode, RegionRouteConfig>;
  store?: AmlScreeningStore;
  executor?: AmlProviderExecutor;
  observability?: AmlScreeningObservability;
  now?: () => number;
  generateId?: () => string;
}

export class AmlScreeningRouter {
  private readonly routes: Map<RegionCode, RegionRouteConfig>;
  private readonly store: AmlScreeningStore;
  private readonly executor: AmlProviderExecutor;
  private readonly observability: AmlScreeningObservability;
  private readonly now: () => number;
  private readonly generateId: () => string;

  constructor(options: AmlScreeningRouterOptions = {}) {
    this.routes = options.routes ?? createDefaultRegionRoutes();
    this.store = options.store ?? new InMemoryAmlScreeningStore();
    this.executor = options.executor ?? defaultDeterministicExecutor();
    this.observability = options.observability ?? createAmlScreeningObservability(undefined, options.now);
    this.now = options.now ?? (() => Date.now());
    this.generateId = options.generateId ?? (() => `aml_${randomUUID()}`);
  }

  getRoute(region: RegionCode): RegionRouteConfig | null {
    const cfg = this.routes.get(region);
    return cfg ? cloneRouteConfig(cfg) : null;
  }

  listRoutes(): RegionRouteConfig[] {
    return Array.from(this.routes.values(), cloneRouteConfig);
  }

  setRoute(config: RegionRouteConfig, context: AmlCorrelationContext = {}): void {
    validateRegionRouteConfig(config);
    this.routes.set(config.region, cloneRouteConfig(config));
    this.observability.emit({
      name: 'aml_screening.route_updated',
      region: config.region,
      providerId: config.primary.providerId,
      ...context,
    });
  }

  async screenAndRecord(
    input: AmlScreeningInput,
    context: AmlCorrelationContext = {},
  ): Promise<AmlScreeningResultResponse> {
    try {
      const validated = validateScreeningInput(input);
      const requestedRegion = validated.region ?? resolveRegionForCountry(validated.countryCode);
      const payloadDigest = computePayloadDigest(validated, requestedRegion);

      const existing = await this.store.getByIdempotencyKey(
        validated.tenantId,
        validated.idempotencyKey,
      );
      if (existing) {
        if (existing.payloadDigest !== payloadDigest) {
          throw new AmlScreeningError(
            'DUPLICATE_SCREENING_CONFLICT',
            'idempotencyKey was already used for a different AML screening payload',
          );
        }
        this.observability.recordReplay();
        this.observability.emit({
          name: 'aml_screening.replayed',
          tenantId: validated.tenantId,
          screeningId: existing.screeningId,
          region: existing.routedRegion,
          providerId: existing.providerId,
          decision: existing.decision,
          ...context,
        });
        return { event: existing, replayed: true };
      }

      const route = this.routes.get(requestedRegion);
      if (!route) {
        throw new AmlScreeningError(
          'REGION_ROUTE_UNAVAILABLE',
          `no AML screening route configured for region ${requestedRegion}`,
        );
      }

      const candidates = [route.primary, ...route.fallbacks];
      const attempts: AmlProviderAttempt[] = [];
      let selectedTarget: RegionProviderTarget | null = null;
      let providerResponse: AmlProviderResponse | null = null;
      let residencyBlockedCount = 0;

      for (const target of candidates) {
        if (!route.allowCrossRegionFallback && target.region !== requestedRegion) {
          residencyBlockedCount += 1;
          attempts.push({
            providerId: target.providerId,
            region: target.region,
            status: 'skipped_residency',
            reason: `cross-region routing from ${requestedRegion} to ${target.region} is disallowed`,
          });
          continue;
        }
        if (target.health === 'offline') {
          attempts.push({
            providerId: target.providerId,
            region: target.region,
            status: 'skipped_unhealthy',
            reason: 'provider marked offline',
          });
          continue;
        }

        try {
          this.observability.emit({
            name: 'aml_screening.routed',
            tenantId: validated.tenantId,
            region: target.region,
            providerId: target.providerId,
            ...context,
          });
          const response = await this.executor(target, {
            tenantId: validated.tenantId,
            subjectId: validated.subjectId,
            countryCode: validated.countryCode,
            region: requestedRegion,
            regime: route.regime,
            amountMinor: validated.amountMinor,
            currency: validated.currency,
          });
          attempts.push({
            providerId: target.providerId,
            region: target.region,
            status: 'succeeded',
          });
          selectedTarget = target;
          providerResponse = response;
          break;
        } catch (err) {
          this.observability.recordProviderFailure();
          attempts.push({
            providerId: target.providerId,
            region: target.region,
            status: 'failed',
            reason: err instanceof Error ? err.message : 'provider error',
          });
        }
      }

      if (!selectedTarget || !providerResponse) {
        const hadOnlyResidencySkips =
          residencyBlockedCount > 0 &&
          attempts.every((a) => a.status === 'skipped_residency' || a.status === 'skipped_unhealthy');
        if (hadOnlyResidencySkips && !route.allowCrossRegionFallback && attempts.some((a) => a.status === 'skipped_residency')) {
          throw new AmlScreeningError(
            'RESIDENCY_VIOLATION',
            `no in-region healthy AML provider available for ${requestedRegion} and cross-region fallback is disabled`,
          );
        }
        throw new AmlScreeningError(
          'REGION_ROUTE_UNAVAILABLE',
          `all AML providers for region ${requestedRegion} failed or are unavailable`,
        );
      }

      const fallbackUsed = selectedTarget.providerId !== route.primary.providerId;
      if (fallbackUsed) {
        this.observability.emit({
          name: 'aml_screening.fallback',
          tenantId: validated.tenantId,
          region: selectedTarget.region,
          providerId: selectedTarget.providerId,
          ...context,
        });
      }

      const decision = evaluateAmlDecision(
        providerResponse.riskScore,
        providerResponse.matchedLists,
        route,
      );

      const event: AmlScreeningResultEvent = {
        eventType: 'aml.screening.result',
        screeningId: this.generateId(),
        tenantId: validated.tenantId,
        subjectHash: hashSubject(validated.tenantId, validated.subjectId),
        idempotencyKey: validated.idempotencyKey,
        payloadDigest,
        countryCode: validated.countryCode,
        requestedRegion,
        routedRegion: selectedTarget.region,
        regime: route.regime,
        providerId: selectedTarget.providerId,
        providerReference: providerResponse.providerReference,
        decision,
        riskScore: providerResponse.riskScore,
        matchedLists: [...providerResponse.matchedLists],
        residencyEnforced: !route.allowCrossRegionFallback,
        fallbackUsed,
        attempts,
        latencyMs: providerResponse.latencyMs,
        occurredAt: new Date(this.now()).toISOString(),
        ...(context.traceId ? { traceId: context.traceId } : {}),
        ...(context.requestId ? { requestId: context.requestId } : {}),
      };

      await this.store.save(event);
      this.observability.recordCompletion(event);
      this.observability.emit({
        name: 'aml_screening.completed',
        tenantId: event.tenantId,
        screeningId: event.screeningId,
        region: event.routedRegion,
        providerId: event.providerId,
        decision: event.decision,
        ...context,
      });

      return { event, replayed: false };
    } catch (error) {
      this.observability.recordRejection();
      this.observability.emit({
        name: 'aml_screening.rejected',
        tenantId: typeof input?.tenantId === 'string' ? input.tenantId : undefined,
        reason: error instanceof AmlScreeningError ? error.code : 'INTERNAL_ERROR',
        ...context,
      });
      throw error;
    }
  }

  async getScreeningResult(tenantId: string, screeningId: string): Promise<AmlScreeningResultEvent> {
    if (!TENANT_ID_PATTERN.test(tenantId) || !screeningId.trim()) {
      throw new AmlScreeningError('INVALID_INPUT', 'tenantId and screeningId are required');
    }
    const found = await this.store.getById(screeningId);
    if (!found) {
      throw new AmlScreeningError('SCREENING_NOT_FOUND', `screening "${screeningId}" not found`);
    }
    if (found.tenantId !== tenantId) {
      throw new AmlScreeningError('TENANT_MISMATCH', 'screening belongs to a different tenant');
    }
    return found;
  }

  async listTenantScreenings(
    tenantId: string,
    filter?: { region?: RegionCode; decision?: AmlDecision; limit?: number },
  ): Promise<AmlScreeningResultEvent[]> {
    if (!TENANT_ID_PATTERN.test(tenantId)) {
      throw new AmlScreeningError('INVALID_INPUT', 'invalid tenantId');
    }
    return this.store.listByTenant(tenantId, filter);
  }

  getObservability(): AmlScreeningObservability {
    return this.observability;
  }
}

function validateScreeningInput(input: AmlScreeningInput): AmlScreeningInput & { countryCode: string } {
  if (!input || typeof input !== 'object') {
    throw new AmlScreeningError('INVALID_INPUT', 'screening input must be an object');
  }
  if (typeof input.tenantId !== 'string' || !TENANT_ID_PATTERN.test(input.tenantId)) {
    throw new AmlScreeningError('INVALID_INPUT', 'tenantId is invalid');
  }
  if (typeof input.subjectId !== 'string' || !SUBJECT_ID_PATTERN.test(input.subjectId)) {
    throw new AmlScreeningError('INVALID_INPUT', 'subjectId is invalid');
  }
  if (
    typeof input.idempotencyKey !== 'string' ||
    !IDEMPOTENCY_KEY_PATTERN.test(input.idempotencyKey)
  ) {
    throw new AmlScreeningError(
      'INVALID_INPUT',
      'idempotencyKey must be 8-128 characters of A-Z, a-z, 0-9, _ or -',
    );
  }
  if (typeof input.countryCode !== 'string') {
    throw new AmlScreeningError('INVALID_INPUT', 'countryCode is required');
  }
  const countryCode = input.countryCode.trim().toUpperCase();
  if (!COUNTRY_CODE_PATTERN.test(countryCode)) {
    throw new AmlScreeningError('INVALID_INPUT', 'countryCode must be a 2-letter ISO-3166 alpha-2 code');
  }
  if (input.region !== undefined && !isSupportedRegion(input.region)) {
    throw new AmlScreeningError('UNSUPPORTED_REGION', `region "${String(input.region)}" is not supported`);
  }
  if (input.amountMinor !== undefined && (!Number.isInteger(input.amountMinor) || input.amountMinor < 0)) {
    throw new AmlScreeningError('INVALID_INPUT', 'amountMinor must be a non-negative integer');
  }
  if (input.currency !== undefined && !/^[A-Z]{3}$/.test(input.currency)) {
    throw new AmlScreeningError('INVALID_INPUT', 'currency must be a 3-letter ISO-4217 uppercase code');
  }
  return { ...input, countryCode };
}

function hashSubject(tenantId: string, subjectId: string): string {
  return createHash('sha256').update(`${tenantId}:${subjectId}`).digest('hex');
}

function computePayloadDigest(input: AmlScreeningInput, region: RegionCode): string {
  const canonical = JSON.stringify([
    input.tenantId,
    input.subjectId,
    input.countryCode,
    region,
    input.amountMinor ?? null,
    input.currency ?? null,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

function cloneRouteConfig(cfg: RegionRouteConfig): RegionRouteConfig {
  return {
    ...cfg,
    primary: { ...cfg.primary },
    fallbacks: cfg.fallbacks.map((fb) => ({ ...fb })),
  };
}

function cloneEvent(event: AmlScreeningResultEvent): AmlScreeningResultEvent {
  return {
    ...event,
    matchedLists: [...event.matchedLists],
    attempts: event.attempts.map((a) => ({ ...a })),
  };
}
