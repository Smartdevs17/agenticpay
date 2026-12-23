/**
 * AML Screening Result Event Pipeline with Per-Region Routing (#1723).
 *
 * Evaluates and routes AML screening result events to region-specific compliance
 * queues and processors (e.g., US-FinCEN, EU-AMLD6, UK-FCA, SG-MAS, APAC, LATAM)
 * with fail-closed validation, deterministic deduplication, fallback/dead-letter
 * isolation, and structured observability hooks.
 */

export type AmlRegion = 'US' | 'EU' | 'UK' | 'SG' | 'APAC' | 'LATAM' | 'GLOBAL';

export type AmlDecision = 'clear' | 'review' | 'block' | 'escalate';

export type AmlRiskBand = 'low' | 'medium' | 'high' | 'critical';

export interface AmlHitDetail {
  readonly listId: string;
  readonly category: 'sanctions' | 'pep' | 'adverse_media' | 'velocity' | 'jurisdiction';
  readonly score: number; // 0..100
  readonly reason: string;
}

export interface AmlScreeningResultEvent {
  readonly eventId: string;
  readonly screeningId: string;
  readonly tenantId: string;
  readonly subjectId: string;
  readonly countryCode: string;
  readonly currency?: string;
  readonly amountMinor?: number;
  readonly decision: AmlDecision;
  readonly riskScore: number; // 0..100
  readonly hits: readonly AmlHitDetail[];
  readonly provider: string;
  readonly evaluatedAtMs: number;
  readonly traceId?: string;
}

export interface RegionRoutingRule {
  readonly region: AmlRegion;
  readonly countries: readonly string[];
  readonly queueName: string;
  readonly reviewThreshold: number;
  readonly blockThreshold: number;
  readonly requireManualSignoffForPep: boolean;
  readonly retentionDays: number;
}

export interface RoutedAmlDispatch {
  readonly eventId: string;
  readonly screeningId: string;
  readonly tenantId: string;
  readonly region: AmlRegion;
  readonly queueName: string;
  readonly effectiveDecision: AmlDecision;
  readonly riskBand: AmlRiskBand;
  readonly requiresManualReview: boolean;
  readonly retentionDays: number;
  readonly routedAtMs: number;
  readonly traceId: string;
  readonly deduplicated: boolean;
}

export interface AmlRegionTransport {
  dispatch(queueName: string, payload: RoutedAmlDispatch, event: AmlScreeningResultEvent): Promise<void>;
}

export interface AmlObservabilityEvent {
  readonly type:
    | 'aml.event.routed'
    | 'aml.event.deduplicated'
    | 'aml.event.fallback'
    | 'aml.event.dead_lettered'
    | 'aml.event.rejected';
  readonly eventId: string;
  readonly region?: AmlRegion;
  readonly decision?: AmlDecision;
  readonly queueName?: string;
  readonly latencyMs: number;
  readonly error?: string;
  readonly traceId?: string;
}

export interface AmlRouterMetrics {
  readonly routed: number;
  readonly deduplicated: number;
  readonly escalatedByRegionPolicy: number;
  readonly fallbackDispatches: number;
  readonly deadLettered: number;
  readonly rejected: number;
  readonly byRegion: Record<AmlRegion, number>;
}

export interface AmlRegionRouterOptions {
  readonly transport: AmlRegionTransport;
  readonly fallbackTransport?: AmlRegionTransport;
  readonly rules?: readonly RegionRoutingRule[];
  readonly clock?: () => number;
  readonly dedupeWindowMs?: number;
  readonly maxDedupeEntries?: number;
  readonly onTelemetry?: (event: AmlObservabilityEvent) => void;
}

export const DEFAULT_AML_REGION_RULES: readonly RegionRoutingRule[] = [
  {
    region: 'US',
    countries: ['US', 'PR', 'VI', 'GU'],
    queueName: 'aml.us.fincen',
    reviewThreshold: 55,
    blockThreshold: 80,
    requireManualSignoffForPep: true,
    retentionDays: 1825,
  },
  {
    region: 'EU',
    countries: ['DE', 'FR', 'NL', 'ES', 'IT', 'IE', 'BE', 'AT', 'PT', 'FI', 'SE', 'PL', 'EE', 'LT', 'LV', 'LU'],
    queueName: 'aml.eu.amld6',
    reviewThreshold: 50,
    blockThreshold: 78,
    requireManualSignoffForPep: true,
    retentionDays: 1825,
  },
  {
    region: 'UK',
    countries: ['GB', 'UK', 'JE', 'GG', 'IM'],
    queueName: 'aml.uk.fca',
    reviewThreshold: 55,
    blockThreshold: 80,
    requireManualSignoffForPep: true,
    retentionDays: 1825,
  },
  {
    region: 'SG',
    countries: ['SG'],
    queueName: 'aml.sg.mas',
    reviewThreshold: 50,
    blockThreshold: 75,
    requireManualSignoffForPep: true,
    retentionDays: 1825,
  },
  {
    region: 'APAC',
    countries: ['AU', 'NZ', 'JP', 'KR', 'HK', 'IN', 'ID', 'MY', 'TH', 'PH', 'VN'],
    queueName: 'aml.apac.compliance',
    reviewThreshold: 60,
    blockThreshold: 82,
    requireManualSignoffForPep: false,
    retentionDays: 1825,
  },
  {
    region: 'LATAM',
    countries: ['BR', 'MX', 'AR', 'CO', 'CL', 'PE', 'UY'],
    queueName: 'aml.latam.compliance',
    reviewThreshold: 60,
    blockThreshold: 82,
    requireManualSignoffForPep: false,
    retentionDays: 1825,
  },
  {
    region: 'GLOBAL',
    countries: [],
    queueName: 'aml.global.default',
    reviewThreshold: 50,
    blockThreshold: 75,
    requireManualSignoffForPep: true,
    retentionDays: 1825,
  },
];

const DECISION_SEVERITY: Record<AmlDecision, number> = {
  clear: 0,
  review: 1,
  escalate: 2,
  block: 3,
};

export function classifyRiskBand(score: number): AmlRiskBand {
  if (score >= 85) return 'critical';
  if (score >= 65) return 'high';
  if (score >= 35) return 'medium';
  return 'low';
}

export function resolveAmlRegionRule(
  countryCode: string,
  rules: readonly RegionRoutingRule[] = DEFAULT_AML_REGION_RULES,
): RegionRoutingRule {
  const normalized = countryCode.trim().toUpperCase();
  const matched = rules.find((r) => r.countries.includes(normalized));
  if (matched) return matched;
  const globalRule = rules.find((r) => r.region === 'GLOBAL');
  if (globalRule) return globalRule;
  return DEFAULT_AML_REGION_RULES[DEFAULT_AML_REGION_RULES.length - 1];
}

export function validateAmlScreeningEvent(event: AmlScreeningResultEvent): string | null {
  if (!event.eventId || !event.eventId.trim()) return 'eventId is required';
  if (!event.screeningId || !event.screeningId.trim()) return 'screeningId is required';
  if (!event.tenantId || !event.tenantId.trim()) return 'tenantId is required';
  if (!event.subjectId || !event.subjectId.trim()) return 'subjectId is required';
  if (!event.countryCode || !/^[A-Za-z]{2}$/.test(event.countryCode.trim())) {
    return 'countryCode must be a 2-letter ISO code';
  }
  if (!Number.isFinite(event.riskScore) || event.riskScore < 0 || event.riskScore > 100) {
    return 'riskScore must be between 0 and 100';
  }
  if (!Number.isFinite(event.evaluatedAtMs) || event.evaluatedAtMs <= 0) {
    return 'evaluatedAtMs must be a positive timestamp';
  }
  if (event.amountMinor !== undefined && (!Number.isFinite(event.amountMinor) || event.amountMinor < 0)) {
    return 'amountMinor must be non-negative';
  }
  for (const hit of event.hits) {
    if (!Number.isFinite(hit.score) || hit.score < 0 || hit.score > 100) {
      return `hit ${hit.listId} has invalid score`;
    }
  }
  return null;
}

export function applyRegionalPolicy(
  event: AmlScreeningResultEvent,
  rule: RegionRoutingRule,
): { effectiveDecision: AmlDecision; escalated: boolean; requiresManualReview: boolean } {
  let effectiveDecision: AmlDecision = event.decision;
  const hasSanctionsHit = event.hits.some((h) => h.category === 'sanctions');
  const hasPepHit = event.hits.some((h) => h.category === 'pep');

  if (hasSanctionsHit || event.riskScore >= rule.blockThreshold) {
    if (DECISION_SEVERITY.block > DECISION_SEVERITY[effectiveDecision]) {
      effectiveDecision = 'block';
    }
  } else if (hasPepHit && rule.requireManualSignoffForPep) {
    if (DECISION_SEVERITY.escalate > DECISION_SEVERITY[effectiveDecision]) {
      effectiveDecision = 'escalate';
    }
  } else if (event.riskScore >= rule.reviewThreshold) {
    if (DECISION_SEVERITY.review > DECISION_SEVERITY[effectiveDecision]) {
      effectiveDecision = 'review';
    }
  }

  const escalated = DECISION_SEVERITY[effectiveDecision] > DECISION_SEVERITY[event.decision];
  const requiresManualReview = effectiveDecision === 'review' || effectiveDecision === 'escalate';
  return { effectiveDecision, escalated, requiresManualReview };
}

export class AmlScreeningRegionRouter {
  private readonly transport: AmlRegionTransport;
  private readonly fallbackTransport?: AmlRegionTransport;
  private readonly rules: readonly RegionRoutingRule[];
  private readonly clock: () => number;
  private readonly dedupeWindowMs: number;
  private readonly maxDedupeEntries: number;
  private readonly onTelemetry?: (event: AmlObservabilityEvent) => void;

  private readonly seen = new Map<string, { dispatch: RoutedAmlDispatch; expiresAtMs: number }>();
  private readonly deadLetters: Array<{ event: AmlScreeningResultEvent; dispatch: RoutedAmlDispatch; reason: string; failedAtMs: number }> = [];

  private routed = 0;
  private deduplicated = 0;
  private escalatedByRegionPolicy = 0;
  private fallbackDispatches = 0;
  private deadLettered = 0;
  private rejected = 0;
  private readonly byRegion: Record<AmlRegion, number> = {
    US: 0,
    EU: 0,
    UK: 0,
    SG: 0,
    APAC: 0,
    LATAM: 0,
    GLOBAL: 0,
  };

  constructor(options: AmlRegionRouterOptions) {
    this.transport = options.transport;
    this.fallbackTransport = options.fallbackTransport;
    this.rules = options.rules ?? DEFAULT_AML_REGION_RULES;
    this.clock = options.clock ?? (() => Date.now());
    this.dedupeWindowMs = options.dedupeWindowMs ?? 10 * 60 * 1000;
    this.maxDedupeEntries = options.maxDedupeEntries ?? 5_000;
    this.onTelemetry = options.onTelemetry;
  }

  async route(event: AmlScreeningResultEvent): Promise<RoutedAmlDispatch> {
    const startMs = this.clock();
    const traceId = event.traceId?.trim() || `aml-trace-${event.eventId}`;

    const validationError = validateAmlScreeningEvent(event);
    if (validationError) {
      this.rejected += 1;
      this.emit({
        type: 'aml.event.rejected',
        eventId: event.eventId || 'unknown',
        latencyMs: Math.max(0, this.clock() - startMs),
        error: validationError,
        traceId,
      });
      throw new Error(`Invalid AML screening event: ${validationError}`);
    }

    this.evictExpiredDedupe(startMs);
    const existing = this.seen.get(event.eventId);
    if (existing && existing.expiresAtMs > startMs) {
      this.deduplicated += 1;
      const replay: RoutedAmlDispatch = { ...existing.dispatch, deduplicated: true };
      this.emit({
        type: 'aml.event.deduplicated',
        eventId: event.eventId,
        region: replay.region,
        decision: replay.effectiveDecision,
        queueName: replay.queueName,
        latencyMs: Math.max(0, this.clock() - startMs),
        traceId,
      });
      return replay;
    }

    const rule = resolveAmlRegionRule(event.countryCode, this.rules);
    const { effectiveDecision, escalated, requiresManualReview } = applyRegionalPolicy(event, rule);
    if (escalated) {
      this.escalatedByRegionPolicy += 1;
    }

    const dispatch: RoutedAmlDispatch = {
      eventId: event.eventId,
      screeningId: event.screeningId,
      tenantId: event.tenantId,
      region: rule.region,
      queueName: rule.queueName,
      effectiveDecision,
      riskBand: classifyRiskBand(event.riskScore),
      requiresManualReview,
      retentionDays: rule.retentionDays,
      routedAtMs: startMs,
      traceId,
      deduplicated: false,
    };

    try {
      await this.transport.dispatch(rule.queueName, dispatch, event);
      this.routed += 1;
      this.byRegion[rule.region] += 1;
      this.rememberDedupe(event.eventId, dispatch, startMs);
      this.emit({
        type: 'aml.event.routed',
        eventId: event.eventId,
        region: rule.region,
        decision: effectiveDecision,
        queueName: rule.queueName,
        latencyMs: Math.max(0, this.clock() - startMs),
        traceId,
      });
      return dispatch;
    } catch (primaryErr) {
      const reason = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
      if (this.fallbackTransport) {
        const fallbackQueue = `aml.fallback.${rule.region.toLowerCase()}`;
        try {
          const fallbackDispatch: RoutedAmlDispatch = { ...dispatch, queueName: fallbackQueue };
          await this.fallbackTransport.dispatch(fallbackQueue, fallbackDispatch, event);
          this.routed += 1;
          this.fallbackDispatches += 1;
          this.byRegion[rule.region] += 1;
          this.rememberDedupe(event.eventId, fallbackDispatch, startMs);
          this.emit({
            type: 'aml.event.fallback',
            eventId: event.eventId,
            region: rule.region,
            decision: effectiveDecision,
            queueName: fallbackQueue,
            latencyMs: Math.max(0, this.clock() - startMs),
            error: reason,
            traceId,
          });
          return fallbackDispatch;
        } catch (fallbackErr) {
          const fallbackReason = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
          this.recordDeadLetter(event, dispatch, `primary=${reason}; fallback=${fallbackReason}`, startMs);
          throw new Error(`AML routing failed for ${event.eventId} (${rule.region}): ${fallbackReason}`);
        }
      }

      this.recordDeadLetter(event, dispatch, reason, startMs);
      throw new Error(`AML routing failed for ${event.eventId} (${rule.region}): ${reason}`);
    }
  }

  getDeadLetters(): ReadonlyArray<{ event: AmlScreeningResultEvent; dispatch: RoutedAmlDispatch; reason: string; failedAtMs: number }> {
    return [...this.deadLetters];
  }

  getMetrics(): AmlRouterMetrics {
    return {
      routed: this.routed,
      deduplicated: this.deduplicated,
      escalatedByRegionPolicy: this.escalatedByRegionPolicy,
      fallbackDispatches: this.fallbackDispatches,
      deadLettered: this.deadLettered,
      rejected: this.rejected,
      byRegion: { ...this.byRegion },
    };
  }

  private recordDeadLetter(
    event: AmlScreeningResultEvent,
    dispatch: RoutedAmlDispatch,
    reason: string,
    startMs: number,
  ): void {
    this.deadLettered += 1;
    this.deadLetters.push({ event, dispatch, reason, failedAtMs: this.clock() });
    this.emit({
      type: 'aml.event.dead_lettered',
      eventId: event.eventId,
      region: dispatch.region,
      decision: dispatch.effectiveDecision,
      queueName: dispatch.queueName,
      latencyMs: Math.max(0, this.clock() - startMs),
      error: reason,
      traceId: dispatch.traceId,
    });
  }

  private rememberDedupe(eventId: string, dispatch: RoutedAmlDispatch, nowMs: number): void {
    if (this.seen.size >= this.maxDedupeEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey !== undefined) {
        this.seen.delete(oldestKey);
      }
    }
    this.seen.set(eventId, { dispatch, expiresAtMs: nowMs + this.dedupeWindowMs });
  }

  private evictExpiredDedupe(nowMs: number): void {
    for (const [key, entry] of this.seen.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        this.seen.delete(key);
      }
    }
  }

  private emit(event: AmlObservabilityEvent): void {
    this.onTelemetry?.(event);
  }
}
