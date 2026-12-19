import { createHash, randomUUID } from 'node:crypto';

export const REQUIRED_COMPLIANCE_CATEGORIES = ['kyc', 'aml', 'sanctions'] as const;
export type ComplianceReviewCategory = (typeof REQUIRED_COMPLIANCE_CATEGORIES)[number];
export type ComplianceReviewCheckStatus = 'pass' | 'fail' | 'warn' | 'error';
export type ComplianceReviewDecision = 'approve' | 'review' | 'reject';

export interface ComplianceReviewPayoutItem {
  id: string;
  recipientId: string;
  /** Integer minor units, represented as a string to avoid precision loss. */
  amountMinor: string;
}
export interface ComplianceReviewCheckOutput {
  status: 'pass' | 'fail' | 'warn';
  details?: Record<string, unknown>;
  reference?: string;
}
export interface ComplianceReviewCheck {
  id: string;
  category: ComplianceReviewCategory;
  timeoutMs?: number;
  run(item: ComplianceReviewPayoutItem, context: { batchId: string; checkedAt: string }): Promise<ComplianceReviewCheckOutput> | ComplianceReviewCheckOutput;
}
export interface ComplianceReviewCheckResult {
  checkId: string;
  category: ComplianceReviewCategory;
  status: ComplianceReviewCheckStatus;
  checkedAt: string;
  durationMs: number;
  details?: Record<string, unknown>;
  reference?: string;
  error?: string;
}
export interface ComplianceReviewItemResult {
  itemId: string;
  decision: ComplianceReviewDecision;
  checks: ComplianceReviewCheckResult[];
}
export interface ComplianceReviewManifest {
  schemaVersion: 1;
  manifestId: string;
  batchId: string;
  createdAt: string;
  completedAt: string;
  decision: ComplianceReviewDecision;
  counts: { approve: number; review: number; reject: number; checks: number; errors: number };
  items: ComplianceReviewItemResult[];
  digest: string;
}
export interface ComplianceReviewEvent {
  type: 'compliance_review.started' | 'compliance_review.completed' | 'compliance_review.check_failed';
  batchId: string;
  itemId?: string;
  checkId?: string;
  decision?: ComplianceReviewDecision;
}
export interface ComplianceReviewMetrics {
  runs: number;
  approved: number;
  reviewed: number;
  rejected: number;
  checkErrors: number;
}
export function createComplianceReviewMetrics(): ComplianceReviewMetrics {
  return { runs: 0, approved: 0, reviewed: 0, rejected: 0, checkErrors: 0 };
}
export class ComplianceReviewError extends Error {
  constructor(readonly code: 'INVALID_BATCH' | 'INVALID_CHECK_MANIFEST', message: string) {
    super(message);
    this.name = 'ComplianceReviewError';
  }
}

/** A failed check rejects; warnings and execution errors require human review. */
export function resolveComplianceReviewDecision(statuses: readonly ComplianceReviewCheckStatus[]): ComplianceReviewDecision {
  if (statuses.length === 0 || statuses.includes('fail')) return 'reject';
  if (statuses.includes('warn') || statuses.includes('error')) return 'review';
  return 'approve';
}

function validateInput(batchId: unknown, items: unknown, checks: readonly ComplianceReviewCheck[]): asserts batchId is string {
  if (typeof batchId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(batchId)) {
    throw new ComplianceReviewError('INVALID_BATCH', 'batchId must be a non-empty identifier');
  }
  if (!Array.isArray(items) || items.length < 1 || items.length > 500) {
    throw new ComplianceReviewError('INVALID_BATCH', 'batch must contain 1..500 payout items');
  }
  const ids = new Set<string>();
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || !item.id.trim() || typeof item.recipientId !== 'string' ||
      !item.recipientId.trim() || typeof item.amountMinor !== 'string' || !/^[1-9][0-9]{0,37}$/.test(item.amountMinor)) {
      throw new ComplianceReviewError('INVALID_BATCH', 'each payout item needs an id, recipientId and positive integer amountMinor');
    }
    if (ids.has(item.id)) throw new ComplianceReviewError('INVALID_BATCH', `duplicate payout item: ${item.id}`);
    ids.add(item.id);
  }
  const categoryCounts = new Map<string, number>();
  const checkIds = new Set<string>();
  for (const check of checks) {
    if (!check || typeof check.id !== 'string' || !check.id.trim() || typeof check.run !== 'function' ||
      !REQUIRED_COMPLIANCE_CATEGORIES.includes(check.category)) {
      throw new ComplianceReviewError('INVALID_CHECK_MANIFEST', 'check definitions need an id, supported category and run function');
    }
    if (checkIds.has(check.id)) throw new ComplianceReviewError('INVALID_CHECK_MANIFEST', `duplicate check id: ${check.id}`);
    checkIds.add(check.id);
    categoryCounts.set(check.category, (categoryCounts.get(check.category) ?? 0) + 1);
  }
  for (const category of REQUIRED_COMPLIANCE_CATEGORIES) {
    if (categoryCounts.get(category) !== 1) {
      throw new ComplianceReviewError('INVALID_CHECK_MANIFEST', `manifest must contain exactly one ${category} check`);
    }
  }
}

async function executeCheck(check: ComplianceReviewCheck, item: ComplianceReviewPayoutItem, batchId: string, checkedAt: string): Promise<ComplianceReviewCheckResult> {
  const started = Date.now();
  const timeoutMs = check.timeoutMs ?? 10_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    return { checkId: check.id, category: check.category, status: 'error', checkedAt, durationMs: 0, error: 'invalid check timeout' };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const output = await Promise.race([
      Promise.resolve().then(() => check.run(item, { batchId, checkedAt })),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('check timed out')), timeoutMs); }),
    ]);
    if (!output || !['pass', 'fail', 'warn'].includes(output.status)) throw new Error('check returned an invalid status');
    return {
      checkId: check.id, category: check.category, status: output.status, checkedAt, durationMs: Date.now() - started,
      ...(output.details ? { details: output.details } : {}),
      ...(output.reference ? { reference: output.reference } : {}),
    };
  } catch (error) {
    return { checkId: check.id, category: check.category, status: 'error', checkedAt, durationMs: Date.now() - started,
      error: error instanceof Error ? error.message : 'check execution failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function createComplianceReviewManifest(input: {
  batchId: string;
  items: readonly ComplianceReviewPayoutItem[];
  checks: readonly ComplianceReviewCheck[];
  now?: () => number;
  metrics?: ComplianceReviewMetrics;
  onEvent?: (event: ComplianceReviewEvent) => void;
}): Promise<ComplianceReviewManifest> {
  validateInput(input.batchId, input.items, input.checks);
  const clock = input.now ?? Date.now;
  const createdAt = new Date(clock()).toISOString();
  input.onEvent?.({ type: 'compliance_review.started', batchId: input.batchId });
  const items: ComplianceReviewItemResult[] = [];
  for (const item of input.items) {
    const results = await Promise.all(input.checks.map((check) => executeCheck(check, item, input.batchId, createdAt)));
    for (const result of results) if (result.status === 'error') {
      if (input.metrics) input.metrics.checkErrors += 1;
      input.onEvent?.({ type: 'compliance_review.check_failed', batchId: input.batchId, itemId: item.id, checkId: result.checkId });
    }
    items.push({ itemId: item.id, decision: resolveComplianceReviewDecision(results.map((result) => result.status)), checks: results });
  }
  const counts = {
    approve: items.filter((item) => item.decision === 'approve').length,
    review: items.filter((item) => item.decision === 'review').length,
    reject: items.filter((item) => item.decision === 'reject').length,
    checks: items.reduce((sum, item) => sum + item.checks.length, 0),
    errors: items.reduce((sum, item) => sum + item.checks.filter((check) => check.status === 'error').length, 0),
  };
  const decision: ComplianceReviewDecision = counts.reject > 0 ? 'reject' : counts.review > 0 ? 'review' : 'approve';
  const completedAt = new Date(clock()).toISOString();
  const manifestId = `cr_${randomUUID()}`;
  const unsigned = { schemaVersion: 1 as const, manifestId, batchId: input.batchId, createdAt, completedAt, decision, counts, items };
  const digest = createHash('sha256').update(JSON.stringify(unsigned)).digest('hex');
  if (input.metrics) {
    input.metrics.runs += 1;
    if (decision === 'approve') input.metrics.approved += 1;
    else if (decision === 'review') input.metrics.reviewed += 1;
    else input.metrics.rejected += 1;
  }
  input.onEvent?.({ type: 'compliance_review.completed', batchId: input.batchId, decision });
  return { ...unsigned, digest };
}
