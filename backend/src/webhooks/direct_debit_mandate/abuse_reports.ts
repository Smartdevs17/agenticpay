import { createHmac, randomUUID } from 'node:crypto';
import type { MandateRegistry } from './mandates.js';

/**
 * Abuse-report intake for direct debit mandates (#1835).
 *
 * Anyone who sees a debit they did not authorise can report it by the mandate
 * reference on their bank statement, without an AgenticPay account. Because the
 * endpoint is public it is built to be hard to abuse in turn:
 *
 * - reporters are identified by a keyed hash of their network address and
 *   never stored raw; the same reporter counts once per mandate;
 * - each reporter may file a bounded number of reports per window;
 * - unknown references get the same `202 accepted` answer as known ones, so the
 *   endpoint cannot be used to discover which mandates exist;
 * - free text is length-capped and never logged.
 *
 * When `reviewThreshold` distinct reporters report the same active mandate,
 * it moves to `under_review`, which blocks new debits until an operator
 * reinstates or cancels it. Provider-signed disputes (indemnity claims) do not
 * come through here: they arrive on the signed webhook and suspend at once.
 */

export const ABUSE_CATEGORIES = ['unauthorized_debit', 'amount_mismatch', 'unknown_merchant', 'other'] as const;
export type AbuseCategory = (typeof ABUSE_CATEGORIES)[number];

export interface AbuseReportInput {
  mandateReference: string;
  category: AbuseCategory;
  description?: string;
}

export interface AbuseReportOptions {
  /** Secret used to hash reporter addresses. Rotate with care: rotation resets dedupe. */
  fingerprintSecret: string;
  reviewThreshold?: number;
  maxReportsPerWindow?: number;
  windowMs?: number;
}

export type AbuseReportOutcome =
  | { status: 'accepted'; reportId: string; escalated: boolean }
  | { status: 'duplicate'; reportId: string }
  | { status: 'rate_limited'; retryAfterSeconds: number }
  | { status: 'invalid'; reason: string };

export interface AbuseReportMetrics {
  received: number;
  accepted: number;
  duplicates: number;
  rateLimited: number;
  invalid: number;
  unknownReference: number;
  escalations: number;
}

interface StoredReport {
  id: string;
  mandateId: string | null;
  category: AbuseCategory;
  reporter: string;
  receivedAt: number;
  /** Shown to operators only; never logged or written to the audit chain. */
  description?: string;
}

const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_DESCRIPTION = 2000;

export class AbuseReportIntake {
  readonly metrics: AbuseReportMetrics = {
    received: 0, accepted: 0, duplicates: 0, rateLimited: 0, invalid: 0, unknownReference: 0, escalations: 0,
  };
  private readonly reports: StoredReport[] = [];
  private readonly byReporterAndMandate = new Map<string, string>();
  private readonly reporterWindow = new Map<string, number[]>();
  private readonly reviewThreshold: number;
  private readonly maxReportsPerWindow: number;
  private readonly windowMs: number;
  private readonly fingerprintSecret: string;
  private readonly registry: MandateRegistry;

  constructor(registry: MandateRegistry, options: AbuseReportOptions) {
    if (!options.fingerprintSecret || options.fingerprintSecret.length < 32) {
      throw new Error('abuse report fingerprint secret must be at least 32 characters');
    }
    this.registry = registry;
    this.fingerprintSecret = options.fingerprintSecret;
    this.reviewThreshold = options.reviewThreshold ?? 3;
    this.maxReportsPerWindow = options.maxReportsPerWindow ?? 5;
    this.windowMs = options.windowMs ?? 60 * 60 * 1000;
  }

  submit(input: unknown, reporterAddress: string, now: number): AbuseReportOutcome {
    this.metrics.received += 1;
    const parsed = parseReport(input);
    if (typeof parsed === 'string') {
      this.metrics.invalid += 1;
      return { status: 'invalid', reason: parsed };
    }

    const reporter = this.fingerprint(reporterAddress);
    const recent = (this.reporterWindow.get(reporter) ?? []).filter((at) => now - at < this.windowMs);
    if (recent.length >= this.maxReportsPerWindow) {
      this.metrics.rateLimited += 1;
      this.reporterWindow.set(reporter, recent);
      return { status: 'rate_limited', retryAfterSeconds: Math.ceil((recent[0] + this.windowMs - now) / 1000) };
    }
    recent.push(now);
    this.reporterWindow.set(reporter, recent);

    const mandate = this.registry.getByReference(parsed.mandateReference);
    const dedupeKey = `${reporter}:${mandate?.id ?? `ref:${parsed.mandateReference}`}`;
    const existing = this.byReporterAndMandate.get(dedupeKey);
    if (existing) {
      this.metrics.duplicates += 1;
      return { status: 'duplicate', reportId: existing };
    }

    const report: StoredReport = {
      id: randomUUID(),
      mandateId: mandate?.id ?? null,
      category: parsed.category,
      reporter,
      receivedAt: now,
      description: parsed.description,
    };
    this.reports.push(report);
    this.byReporterAndMandate.set(dedupeKey, report.id);
    this.metrics.accepted += 1;
    if (!mandate) {
      // Kept for operators (a reference we do not know may be a phishing lure), but answered identically.
      this.metrics.unknownReference += 1;
      return { status: 'accepted', reportId: report.id, escalated: false };
    }

    this.registry.audit.append({
      at: now,
      mandateId: mandate.id,
      action: 'abuse_report.received',
      actor: 'public',
      detail: { reportId: report.id, category: report.category, reporter: reporter.slice(0, 16) },
    });

    const distinctReporters = new Set(
      this.reports.filter((stored) => stored.mandateId === mandate.id).map((stored) => stored.reporter),
    ).size;
    let escalated = false;
    if (distinctReporters >= this.reviewThreshold && mandate.status === 'active') {
      this.registry.transition(mandate.id, 'review', 'system', now, { reason: 'abuse_reports', distinctReporters });
      this.metrics.escalations += 1;
      escalated = true;
    }
    return { status: 'accepted', reportId: report.id, escalated };
  }

  /** Reports for operator review; reporter fingerprints only, never addresses. */
  reportsFor(mandateId: string): ReadonlyArray<Readonly<StoredReport>> {
    return this.reports.filter((report) => report.mandateId === mandateId);
  }

  private fingerprint(address: string): string {
    return createHmac('sha256', this.fingerprintSecret).update(address || 'unknown').digest('hex');
  }
}

function parseReport(input: unknown): AbuseReportInput | string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return 'body must be an object';
  const { mandateReference, category, description, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return 'unknown fields';
  if (typeof mandateReference !== 'string' || !REFERENCE.test(mandateReference)) return 'mandateReference is invalid';
  if (typeof category !== 'string' || !(ABUSE_CATEGORIES as readonly string[]).includes(category)) return 'category is invalid';
  if (description !== undefined && (typeof description !== 'string' || description.length > MAX_DESCRIPTION)) {
    return `description must be at most ${MAX_DESCRIPTION} characters`;
  }
  return { mandateReference, category: category as AbuseCategory, description: description as string | undefined };
}
