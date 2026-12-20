/**
 * Signed webhook receiver & append-only hash-chained analyst decision log
 * with jurisdictional routing (#1755).
 *
 * Routes analyst compliance decisions into regional residency partitions
 * (`EU`, `UK`, `US`, `APAC`, `AF`, `GLOBAL`), verifies HMAC-SHA256 webhook
 * signatures with multi-secret rotation & timestamp replay protection,
 * maintains per-partition tamper-evident SHA-256 hash chains, enforces dual
 * sign-off on high-risk decisions, and emits structured JSON observability.
 * Uses only Node built-ins (`node:crypto`).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const ANALYST_DECISION_SIGNATURE_HEADER =
  'x-agenticpay-decision-signature';

export type ResidencyPartition = 'EU' | 'UK' | 'US' | 'APAC' | 'AF' | 'GLOBAL';
export type DecisionOutcome = 'approved' | 'rejected' | 'escalated';
export type DecisionSeverity = 'low' | 'medium' | 'high' | 'critical';
export type DecisionLogStatus = 'pending_second_signoff' | 'finalized';

export interface DecisionJurisdictionRoute {
  country: string;
  residencyPartition: ResidencyPartition;
  complianceQueue: string;
  retentionDays: number;
  mandatoryDualSignoff: boolean;
}

export interface AnalystDecisionRecord {
  decisionId: string;
  caseId: string;
  orgId: string;
  country: string;
  residencyPartition: ResidencyPartition;
  complianceQueue: string;
  retentionUntilMs: number;
  outcome: DecisionOutcome;
  severity: DecisionSeverity;
  rationale: string;
  primaryAnalystId: string;
  primaryAnalystEmail?: string;
  secondaryAnalystId: string | null;
  status: DecisionLogStatus;
  createdAt: number;
  updatedAt: number;
  sequence: number;
  previousHash: string;
  entryHash: string;
}

export interface DecisionWebhookResponse {
  status: number;
  duplicate?: boolean;
  body: Record<string, unknown>;
}

const DEFAULT_TOLERANCE_SECONDS = 300;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const VALID_OUTCOMES = new Set<DecisionOutcome>([
  'approved',
  'rejected',
  'escalated',
]);
const VALID_SEVERITIES = new Set<DecisionSeverity>([
  'low',
  'medium',
  'high',
  'critical',
]);

const EU_COUNTRIES = new Set([
  'DE',
  'FR',
  'NL',
  'ES',
  'IT',
  'IE',
  'SE',
  'PL',
  'BE',
  'AT',
  'PT',
  'FI',
]);
const APAC_COUNTRIES = new Set(['SG', 'JP', 'AU', 'NZ', 'KR', 'HK']);
const AF_COUNTRIES = new Set(['NG', 'KE', 'ZA', 'GH', 'SN', 'EG']);

export function resolveDecisionJurisdiction(
  rawCountry: string,
  options: { strict?: boolean } = {},
): DecisionJurisdictionRoute {
  const country = String(rawCountry ?? '')
    .trim()
    .toUpperCase();
  if (!COUNTRY_RE.test(country)) {
    throw new Error('country must be a 2-letter ISO-3166 alpha-2 code');
  }
  if (EU_COUNTRIES.has(country)) {
    return {
      country,
      residencyPartition: 'EU',
      complianceQueue: 'eu-aml-desk',
      retentionDays: 2555,
      mandatoryDualSignoff: true,
    };
  }
  if (country === 'GB') {
    return {
      country,
      residencyPartition: 'UK',
      complianceQueue: 'uk-fca-desk',
      retentionDays: 2555,
      mandatoryDualSignoff: true,
    };
  }
  if (country === 'US' || country === 'CA') {
    return {
      country,
      residencyPartition: 'US',
      complianceQueue: 'us-fincen-desk',
      retentionDays: 1825,
      mandatoryDualSignoff: false,
    };
  }
  if (APAC_COUNTRIES.has(country)) {
    return {
      country,
      residencyPartition: 'APAC',
      complianceQueue: 'apac-mas-desk',
      retentionDays: 1825,
      mandatoryDualSignoff: false,
    };
  }
  if (AF_COUNTRIES.has(country)) {
    return {
      country,
      residencyPartition: 'AF',
      complianceQueue: 'af-compliance-desk',
      retentionDays: 1825,
      mandatoryDualSignoff: false,
    };
  }
  if (options.strict) {
    throw new Error(`unsupported jurisdiction: ${country}`);
  }
  return {
    country,
    residencyPartition: 'GLOBAL',
    complianceQueue: 'global-risk-desk',
    retentionDays: 1825,
    mandatoryDualSignoff: false,
  };
}

export function signDecisionWebhookPayload(
  secret: string,
  payload: string,
  timestampSeconds: number,
): string {
  const mac = createHmac('sha256', secret)
    .update(`${timestampSeconds}.${payload}`, 'utf8')
    .digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export function verifyDecisionWebhookSignature(
  payload: string,
  header: string | undefined,
  secrets: readonly string[],
  nowSeconds: number,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
): { valid: boolean; reason?: string } {
  if (!header) return { valid: false, reason: 'missing_signature' };
  const parts = Object.fromEntries(
    header
      .split(',')
      .map((kv) => kv.trim().split('='))
      .filter((pair): pair is [string, string] => pair.length === 2),
  );
  const timestamp = Number.parseInt(parts.t ?? '', 10);
  const sig = parts.v1 ?? '';
  if (!Number.isInteger(timestamp) || !/^[0-9a-f]{64}$/i.test(sig)) {
    return { valid: false, reason: 'malformed_signature' };
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { valid: false, reason: 'timestamp_out_of_window' };
  }

  const suppliedBuf = Buffer.from(sig.toLowerCase(), 'utf8');
  for (const secret of secrets) {
    if (!secret) continue;
    const expected = createHmac('sha256', secret)
      .update(`${timestamp}.${payload}`, 'utf8')
      .digest('hex');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (
      suppliedBuf.length === expectedBuf.length &&
      timingSafeEqual(suppliedBuf, expectedBuf)
    ) {
      return { valid: true };
    }
  }
  return { valid: false, reason: 'signature_mismatch' };
}

function computeEntryHash(
  entry: Omit<AnalystDecisionRecord, 'entryHash'>,
): string {
  const canonical = JSON.stringify({
    caseId: entry.caseId,
    complianceQueue: entry.complianceQueue,
    country: entry.country,
    createdAt: entry.createdAt,
    decisionId: entry.decisionId,
    orgId: entry.orgId,
    outcome: entry.outcome,
    previousHash: entry.previousHash,
    primaryAnalystId: entry.primaryAnalystId,
    rationale: entry.rationale,
    residencyPartition: entry.residencyPartition,
    retentionUntilMs: entry.retentionUntilMs,
    secondaryAnalystId: entry.secondaryAnalystId,
    sequence: entry.sequence,
    severity: entry.severity,
    status: entry.status,
    updatedAt: entry.updatedAt,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export interface AnalystDecisionLogOptions {
  secrets: readonly string[];
  strictJurisdiction?: boolean;
  toleranceSeconds?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export class AnalystDecisionLogReceiver {
  private readonly secrets: readonly string[];
  private readonly strictJurisdiction: boolean;
  private readonly toleranceSeconds: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly seenEvents = new Map<string, DecisionWebhookResponse>();
  private readonly decisions = new Map<string, AnalystDecisionRecord>();
  private readonly chains = new Map<
    ResidencyPartition,
    AnalystDecisionRecord[]
  >();
  private readonly counters = new Map<string, number>();

  constructor(options: AnalystDecisionLogOptions) {
    if (!options.secrets || options.secrets.length === 0) {
      throw new Error('at least one webhook signing secret is required');
    }
    this.secrets = [...options.secrets];
    this.strictJurisdiction = Boolean(options.strictJurisdiction);
    this.toleranceSeconds =
      options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((line) => console.info(line));
  }

  private emit(event: string, fields: Record<string, unknown>): void {
    this.counters.set(event, (this.counters.get(event) ?? 0) + 1);
    try {
      this.log(
        JSON.stringify({
          service: 'analyst-decision-log',
          event,
          timestamp: this.now(),
          ...fields,
        }),
      );
    } catch {
      // Never break webhook handling on logging failure.
    }
  }

  handle(
    rawPayload: string,
    signatureHeader: string | undefined,
  ): DecisionWebhookResponse {
    const nowMs = this.now();
    const check = verifyDecisionWebhookSignature(
      rawPayload,
      signatureHeader,
      this.secrets,
      Math.floor(nowMs / 1000),
      this.toleranceSeconds,
    );
    if (!check.valid) {
      this.emit('analyst_decision_log.signature_rejected', {
        reason: check.reason,
      });
      return {
        status: 401,
        body: {
          error: {
            code: 'INVALID_SIGNATURE',
            message: `webhook signature rejected (${check.reason})`,
          },
        },
      };
    }

    let envelope: {
      id?: string;
      type?: string;
      data?: Record<string, unknown>;
    };
    try {
      envelope = JSON.parse(rawPayload) as typeof envelope;
    } catch {
      return {
        status: 400,
        body: {
          error: { code: 'INVALID_JSON', message: 'payload is not valid JSON' },
        },
      };
    }

    if (!envelope.id || !SAFE_ID.test(envelope.id)) {
      return {
        status: 422,
        body: {
          error: { code: 'INVALID_EVENT', message: 'event id is invalid' },
        },
      };
    }

    const prior = this.seenEvents.get(envelope.id);
    if (prior) {
      this.emit('analyst_decision_log.duplicate_event', {
        eventId: envelope.id,
      });
      return { ...prior, duplicate: true };
    }

    const data = envelope.data ?? {};
    let response: DecisionWebhookResponse;

    if (envelope.type === 'analyst.decision.recorded') {
      response = this.handleDecisionRecorded(data, nowMs);
    } else if (envelope.type === 'analyst.decision.countersigned') {
      response = this.handleCountersigned(data, nowMs);
    } else {
      response = {
        status: 422,
        body: {
          error: {
            code: 'UNSUPPORTED_EVENT',
            message: `unsupported event type: ${String(envelope.type)}`,
          },
        },
      };
    }

    if (response.status >= 200 && response.status < 300) {
      this.seenEvents.set(envelope.id, response);
    }
    return response;
  }

  private handleDecisionRecorded(
    data: Record<string, unknown>,
    nowMs: number,
  ): DecisionWebhookResponse {
    const decisionId = String(data.decisionId ?? '');
    const caseId = String(data.caseId ?? '');
    const orgId = String(data.orgId ?? '');
    const primaryAnalystId = String(data.analystId ?? '');
    const primaryAnalystEmail =
      typeof data.analystEmail === 'string' ? data.analystEmail : undefined;
    const outcome = String(data.outcome ?? '') as DecisionOutcome;
    const severity = String(data.severity ?? 'medium') as DecisionSeverity;
    const rationale = String(data.rationale ?? '').trim();

    if (
      !SAFE_ID.test(decisionId) ||
      !SAFE_ID.test(caseId) ||
      !SAFE_ID.test(orgId) ||
      !SAFE_ID.test(primaryAnalystId)
    ) {
      return {
        status: 422,
        body: {
          error: {
            code: 'INVALID_EVENT',
            message: 'decisionId, caseId, orgId, and analystId are required',
          },
        },
      };
    }
    if (!VALID_OUTCOMES.has(outcome) || !VALID_SEVERITIES.has(severity)) {
      return {
        status: 422,
        body: {
          error: {
            code: 'INVALID_EVENT',
            message: 'invalid decision outcome or severity',
          },
        },
      };
    }
    if (rationale.length < 3 || rationale.length > 2000) {
      return {
        status: 422,
        body: {
          error: {
            code: 'INVALID_EVENT',
            message: 'rationale must be 3..2000 characters',
          },
        },
      };
    }
    if (this.decisions.has(decisionId)) {
      return {
        status: 409,
        body: {
          error: {
            code: 'DECISION_EXISTS',
            message: `decision ${decisionId} already recorded`,
          },
        },
      };
    }

    let route: DecisionJurisdictionRoute;
    try {
      route = resolveDecisionJurisdiction(String(data.country ?? ''), {
        strict: this.strictJurisdiction,
      });
    } catch (err) {
      return {
        status: 422,
        body: {
          error: {
            code: 'JURISDICTION_UNSUPPORTED',
            message: err instanceof Error ? err.message : 'invalid country',
          },
        },
      };
    }

    const needsDualSignoff =
      severity === 'critical' ||
      (route.mandatoryDualSignoff &&
        (severity === 'high' || outcome === 'escalated'));
    const partitionChain = this.chains.get(route.residencyPartition) ?? [];
    const previousHash =
      partitionChain.length > 0
        ? partitionChain[partitionChain.length - 1].entryHash
        : '0'.repeat(64);
    const base: Omit<AnalystDecisionRecord, 'entryHash'> = {
      decisionId,
      caseId,
      orgId,
      country: route.country,
      residencyPartition: route.residencyPartition,
      complianceQueue: route.complianceQueue,
      retentionUntilMs: nowMs + route.retentionDays * 86_400_000,
      outcome,
      severity,
      rationale,
      primaryAnalystId,
      ...(primaryAnalystEmail ? { primaryAnalystEmail } : {}),
      secondaryAnalystId: null,
      status: needsDualSignoff ? 'pending_second_signoff' : 'finalized',
      createdAt: nowMs,
      updatedAt: nowMs,
      sequence: partitionChain.length + 1,
      previousHash,
    };
    const record: AnalystDecisionRecord = {
      ...base,
      entryHash: computeEntryHash(base),
    };

    partitionChain.push(record);
    this.chains.set(route.residencyPartition, partitionChain);
    this.decisions.set(decisionId, record);

    this.emit('analyst_decision_log.recorded', {
      decisionId,
      caseId,
      residencyPartition: record.residencyPartition,
      complianceQueue: record.complianceQueue,
      outcome: record.outcome,
      status: record.status,
    });

    return {
      status: 200,
      body: {
        data: {
          decisionId: record.decisionId,
          residencyPartition: record.residencyPartition,
          complianceQueue: record.complianceQueue,
          status: record.status,
          entryHash: record.entryHash,
        },
      },
    };
  }

  private handleCountersigned(
    data: Record<string, unknown>,
    nowMs: number,
  ): DecisionWebhookResponse {
    const decisionId = String(data.decisionId ?? '');
    const reviewerId = String(data.reviewerId ?? '');
    if (!SAFE_ID.test(decisionId) || !SAFE_ID.test(reviewerId)) {
      return {
        status: 422,
        body: {
          error: {
            code: 'INVALID_EVENT',
            message: 'decisionId and reviewerId are required',
          },
        },
      };
    }

    const existing = this.decisions.get(decisionId);
    if (!existing) {
      return {
        status: 404,
        body: {
          error: {
            code: 'DECISION_NOT_FOUND',
            message: `decision ${decisionId} not found`,
          },
        },
      };
    }
    if (existing.status !== 'pending_second_signoff') {
      return {
        status: 409,
        body: {
          error: {
            code: 'ILLEGAL_TRANSITION',
            message: `decision ${decisionId} is already finalized`,
          },
        },
      };
    }
    if (reviewerId === existing.primaryAnalystId) {
      return {
        status: 403,
        body: {
          error: {
            code: 'SELF_COUNTERSIGN_FORBIDDEN',
            message: 'secondary reviewer must differ from primary analyst',
          },
        },
      };
    }

    const partitionChain = this.chains.get(existing.residencyPartition) ?? [];
    const previousHash = partitionChain[partitionChain.length - 1].entryHash;
    const base: Omit<AnalystDecisionRecord, 'entryHash'> = {
      ...existing,
      secondaryAnalystId: reviewerId,
      status: 'finalized',
      updatedAt: nowMs,
      sequence: partitionChain.length + 1,
      previousHash,
    };
    const finalized: AnalystDecisionRecord = {
      ...base,
      entryHash: computeEntryHash(base),
    };

    partitionChain.push(finalized);
    this.decisions.set(decisionId, finalized);
    this.emit('analyst_decision_log.countersigned', {
      decisionId,
      residencyPartition: finalized.residencyPartition,
      reviewerId,
    });

    return {
      status: 200,
      body: {
        data: {
          decisionId: finalized.decisionId,
          status: finalized.status,
          secondaryAnalystId: finalized.secondaryAnalystId,
          entryHash: finalized.entryHash,
        },
      },
    };
  }

  getDecision(decisionId: string): AnalystDecisionRecord | null {
    const found = this.decisions.get(decisionId);
    return found ? { ...found } : null;
  }

  listPartition(partition: ResidencyPartition): AnalystDecisionRecord[] {
    return (this.chains.get(partition) ?? []).map((entry) => ({ ...entry }));
  }

  verifyPartitionChain(partition: ResidencyPartition): boolean {
    const chain = this.chains.get(partition) ?? [];
    let expectedPrev = '0'.repeat(64);
    for (let i = 0; i < chain.length; i += 1) {
      const entry = chain[i];
      if (entry.sequence !== i + 1 || entry.previousHash !== expectedPrev) {
        return false;
      }
      const { entryHash, ...rest } = entry;
      if (computeEntryHash(rest) !== entryHash) {
        return false;
      }
      expectedPrev = entryHash;
    }
    return true;
  }

  metricsSnapshot(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.counters);
  }
}
