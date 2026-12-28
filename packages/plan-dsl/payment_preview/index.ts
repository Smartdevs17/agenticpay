/**
 * Payment preview & human-in-the-loop (HITL) review DSL (#1722).
 *
 * A tenant publishes a concise review policy that decides whether a payment
 * preview can auto-approve, requires one or more human reviewers before
 * execution, or must be blocked outright:
 *
 *   # comments start with '#'
 *   rule high_value   when amount>=100000 currency=USD -> require_review reviewers=2 sla=4h
 *   rule cross_border when cross_border=true           -> require_review reviewers=1 sla=2h
 *   rule high_risk    when risk>=90                    -> block reason=high_risk_score
 *   default                                            -> auto_approve
 *
 * Every preview carries a canonical SHA-256 digest (`previewDigest`, computed
 * with Web Crypto) covering its immutable payment terms. Human reviewers bind
 * their decision to that digest so no terms can drift between preview and
 * execution. Dependency free; runs in Node.js and Cloudflare Workers.
 */

export const PREVIEW_ACTIONS = ['auto_approve', 'require_review', 'block'] as const;
export type PreviewAction = (typeof PREVIEW_ACTIONS)[number];

export const PAYMENT_CHANNELS = ['card', 'ach', 'wire', 'crypto', 'wallet'] as const;
export type PaymentChannel = (typeof PAYMENT_CHANNELS)[number];

export const MAX_POLICY_BYTES = 16 * 1024;
export const MAX_POLICY_RULES = 200;
export const MAX_REQUIRED_REVIEWERS = 5;
export const MIN_SLA_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_SLA_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_PREVIEW_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export type PreviewErrorCode =
  | 'POLICY_TOO_LARGE'
  | 'SYNTAX_ERROR'
  | 'INVALID_TENANT'
  | 'INVALID_RULE_ID'
  | 'DUPLICATE_RULE'
  | 'INVALID_CONDITION'
  | 'INVALID_ACTION'
  | 'INVALID_REVIEWERS'
  | 'INVALID_SLA'
  | 'EMPTY_POLICY'
  | 'INVALID_PREVIEW'
  | 'PREVIEW_EXPIRED'
  | 'DUPLICATE_REVIEWER'
  | 'UNAUTHORIZED_TRANSITION'
  | 'DIGEST_MISMATCH';

export const PAYMENT_PREVIEW_HTTP_STATUS: Record<PreviewErrorCode, number> = {
  POLICY_TOO_LARGE: 413,
  SYNTAX_ERROR: 422,
  INVALID_TENANT: 404,
  INVALID_RULE_ID: 422,
  DUPLICATE_RULE: 422,
  INVALID_CONDITION: 422,
  INVALID_ACTION: 422,
  INVALID_REVIEWERS: 422,
  INVALID_SLA: 422,
  EMPTY_POLICY: 422,
  INVALID_PREVIEW: 422,
  PREVIEW_EXPIRED: 410,
  DUPLICATE_REVIEWER: 409,
  UNAUTHORIZED_TRANSITION: 409,
  DIGEST_MISMATCH: 409,
};

export class PaymentPreviewError extends Error {
  readonly code: PreviewErrorCode;
  readonly line?: number;

  constructor(code: PreviewErrorCode, message: string, line?: number) {
    super(message);
    this.name = 'PaymentPreviewError';
    this.code = code;
    if (line !== undefined) this.line = line;
  }
}

export interface PreviewRuleConditions {
  amountMinMinor?: number;
  amountMaxMinor?: number;
  currency?: string;
  riskMin?: number;
  riskMax?: number;
  crossBorder?: boolean;
  channel?: PaymentChannel;
}

export interface PreviewOutcomeSpec {
  action: PreviewAction;
  /** Number of distinct human approvals required when `action === 'require_review'`. */
  requiredReviewers: number;
  /** Review SLA duration in ms when `action === 'require_review'`. */
  slaMs: number | null;
  /** Optional machine-readable reason when `action === 'block'`. */
  reason: string | null;
}

export interface PreviewRule extends PreviewOutcomeSpec {
  id: string;
  conditions: PreviewRuleConditions;
  line: number;
}

export interface PaymentPreviewPolicy {
  tenantId: string;
  rules: PreviewRule[];
  defaultOutcome: PreviewOutcomeSpec;
}

export interface PaymentPreviewInput {
  previewId: string;
  tenantId: string;
  currency: string;
  /** Base amount in minor units (e.g. cents). Must be a positive safe integer. */
  subtotalMinor: number;
  /** Processing/network fee in minor units (>= 0). */
  feeMinor: number;
  /** Tax in minor units (>= 0). */
  taxMinor: number;
  recipientId: string;
  channel: PaymentChannel;
  crossBorder: boolean;
  /** Risk score 0..100. */
  riskScore: number;
  createdAt: number;
  /** Optional override for preview expiry (ms epoch). Defaults to `createdAt + DEFAULT_PREVIEW_TTL_MS`. */
  expiresAt?: number;
  /** Optional reference (e.g. invoice or order ID). */
  reference?: string;
}

export type PreviewStatus = 'approved' | 'pending_review' | 'rejected' | 'blocked' | 'expired';

export type ReviewDecisionKind = 'approve' | 'reject';

export interface ReviewDecision {
  reviewerId: string;
  decision: ReviewDecisionKind;
  note: string | null;
  decidedAt: number;
  digest: string;
}

export interface PaymentPreview {
  previewId: string;
  tenantId: string;
  currency: string;
  subtotalMinor: number;
  feeMinor: number;
  taxMinor: number;
  totalMinor: number;
  recipientId: string;
  channel: PaymentChannel;
  crossBorder: boolean;
  riskScore: number;
  reference: string | null;
  matchedRuleId: string;
  action: PreviewAction;
  status: PreviewStatus;
  requiredReviewers: number;
  blockReason: string | null;
  createdAt: number;
  reviewSlaAt: number | null;
  expiresAt: number;
  /** SHA-256 hex digest over the immutable payment preview terms. */
  previewDigest: string;
  reviews: ReviewDecision[];
}

export interface PreviewObservabilityHooks {
  onLog?: (event: string, fields: Record<string, unknown>) => void;
  onMetric?: (name: string, value: number, tags?: Record<string, string>) => void;
  onTrace?: (span: string, attributes: Record<string, unknown>) => void;
}

const TENANT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const RULE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const REASON_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SLA_RE = /^([1-9][0-9]*)(m|h|d)$/;
const NON_NEG_INT_RE = /^(0|[1-9][0-9]*)$/;

function parseSlaMs(raw: string, line: number): number {
  const match = SLA_RE.exec(raw);
  if (!match) {
    throw new PaymentPreviewError(
      'INVALID_SLA',
      `sla must be a positive integer followed by m, h, or d (got "${raw.slice(0, 24)}")`,
      line,
    );
  }
  const amount = Number(match[1]);
  const unit = match[2];
  const multiplier = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  const ms = amount * multiplier;
  if (!Number.isSafeInteger(ms) || ms < MIN_SLA_MS || ms > MAX_SLA_MS) {
    throw new PaymentPreviewError(
      'INVALID_SLA',
      `sla must be between ${MIN_SLA_MS / 60_000}m and ${MAX_SLA_MS / 86_400_000}d`,
      line,
    );
  }
  return ms;
}

function parseConditions(raw: string, line: number): PreviewRuleConditions {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new PaymentPreviewError('INVALID_CONDITION', 'rule must declare at least one condition', line);
  }
  const conditions: PreviewRuleConditions = {};
  for (const token of tokens) {
    if (token.startsWith('amount>=')) {
      const val = token.slice('amount>='.length);
      if (!NON_NEG_INT_RE.test(val)) {
        throw new PaymentPreviewError('INVALID_CONDITION', `invalid amount>= value "${val}"`, line);
      }
      conditions.amountMinMinor = Number(val);
    } else if (token.startsWith('amount<=')) {
      const val = token.slice('amount<='.length);
      if (!NON_NEG_INT_RE.test(val)) {
        throw new PaymentPreviewError('INVALID_CONDITION', `invalid amount<= value "${val}"`, line);
      }
      conditions.amountMaxMinor = Number(val);
    } else if (token.startsWith('risk>=')) {
      const val = token.slice('risk>='.length);
      if (!NON_NEG_INT_RE.test(val) || Number(val) > 100) {
        throw new PaymentPreviewError('INVALID_CONDITION', `risk>= must be an integer 0..100`, line);
      }
      conditions.riskMin = Number(val);
    } else if (token.startsWith('risk<=')) {
      const val = token.slice('risk<='.length);
      if (!NON_NEG_INT_RE.test(val) || Number(val) > 100) {
        throw new PaymentPreviewError('INVALID_CONDITION', `risk<= must be an integer 0..100`, line);
      }
      conditions.riskMax = Number(val);
    } else if (token.startsWith('currency=')) {
      const val = token.slice('currency='.length);
      if (!CURRENCY_RE.test(val)) {
        throw new PaymentPreviewError('INVALID_CONDITION', `currency must be a 3-letter ISO code`, line);
      }
      conditions.currency = val;
    } else if (token.startsWith('cross_border=')) {
      const val = token.slice('cross_border='.length);
      if (val !== 'true' && val !== 'false') {
        throw new PaymentPreviewError('INVALID_CONDITION', `cross_border must be true or false`, line);
      }
      conditions.crossBorder = val === 'true';
    } else if (token.startsWith('channel=')) {
      const val = token.slice('channel='.length);
      if (!(PAYMENT_CHANNELS as readonly string[]).includes(val)) {
        throw new PaymentPreviewError(
          'INVALID_CONDITION',
          `channel must be one of ${PAYMENT_CHANNELS.join(', ')}`,
          line,
        );
      }
      conditions.channel = val as PaymentChannel;
    } else {
      throw new PaymentPreviewError(
        'INVALID_CONDITION',
        `unsupported condition "${token.slice(0, 32)}"`,
        line,
      );
    }
  }
  if (
    conditions.amountMinMinor !== undefined &&
    conditions.amountMaxMinor !== undefined &&
    conditions.amountMinMinor > conditions.amountMaxMinor
  ) {
    throw new PaymentPreviewError('INVALID_CONDITION', 'amount>= cannot exceed amount<=', line);
  }
  if (
    conditions.riskMin !== undefined &&
    conditions.riskMax !== undefined &&
    conditions.riskMin > conditions.riskMax
  ) {
    throw new PaymentPreviewError('INVALID_CONDITION', 'risk>= cannot exceed risk<=', line);
  }
  return conditions;
}

function parseOutcome(raw: string, line: number): PreviewOutcomeSpec {
  const [action, ...options] = raw.trim().split(/\s+/).filter(Boolean);
  if (!(PREVIEW_ACTIONS as readonly string[]).includes(action ?? '')) {
    throw new PaymentPreviewError(
      'INVALID_ACTION',
      `action must be one of ${PREVIEW_ACTIONS.join(', ')}`,
      line,
    );
  }
  const opts = new Map<string, string>();
  for (const opt of options) {
    const idx = opt.indexOf('=');
    if (idx <= 0 || idx === opt.length - 1) {
      throw new PaymentPreviewError('SYNTAX_ERROR', `malformed option "${opt.slice(0, 32)}"`, line);
    }
    const key = opt.slice(0, idx);
    const val = opt.slice(idx + 1);
    if (opts.has(key)) {
      throw new PaymentPreviewError('SYNTAX_ERROR', `duplicate option "${key}"`, line);
    }
    opts.set(key, val);
  }

  if (action === 'auto_approve') {
    if (opts.size > 0) {
      throw new PaymentPreviewError('SYNTAX_ERROR', 'auto_approve does not accept options', line);
    }
    return { action: 'auto_approve', requiredReviewers: 0, slaMs: null, reason: null };
  }

  if (action === 'require_review') {
    for (const key of opts.keys()) {
      if (key !== 'reviewers' && key !== 'sla') {
        throw new PaymentPreviewError('SYNTAX_ERROR', `unknown require_review option "${key}"`, line);
      }
    }
    const reviewersRaw = opts.get('reviewers') ?? '1';
    if (!NON_NEG_INT_RE.test(reviewersRaw)) {
      throw new PaymentPreviewError('INVALID_REVIEWERS', 'reviewers must be a positive integer', line);
    }
    const requiredReviewers = Number(reviewersRaw);
    if (requiredReviewers < 1 || requiredReviewers > MAX_REQUIRED_REVIEWERS) {
      throw new PaymentPreviewError(
        'INVALID_REVIEWERS',
        `reviewers must be between 1 and ${MAX_REQUIRED_REVIEWERS}`,
        line,
      );
    }
    const slaMs = opts.has('sla') ? parseSlaMs(opts.get('sla')!, line) : 4 * 3_600_000;
    return { action: 'require_review', requiredReviewers, slaMs, reason: null };
  }

  // block
  for (const key of opts.keys()) {
    if (key !== 'reason') {
      throw new PaymentPreviewError('SYNTAX_ERROR', `unknown block option "${key}"`, line);
    }
  }
  const reason = opts.get('reason') ?? null;
  if (reason !== null && !REASON_RE.test(reason)) {
    throw new PaymentPreviewError('SYNTAX_ERROR', `invalid block reason "${reason.slice(0, 32)}"`, line);
  }
  return { action: 'block', requiredReviewers: 0, slaMs: null, reason };
}

/**
 * Parse a tenant's payment preview HITL review policy DSL.
 */
export function parsePaymentPreviewPolicy(tenantId: string, source: string): PaymentPreviewPolicy {
  if (!TENANT_RE.test(tenantId)) {
    throw new PaymentPreviewError('INVALID_TENANT', `invalid tenantId "${tenantId.slice(0, 32)}"`);
  }
  if (new TextEncoder().encode(source).byteLength > MAX_POLICY_BYTES) {
    throw new PaymentPreviewError(
      'POLICY_TOO_LARGE',
      `policy exceeds maximum size of ${MAX_POLICY_BYTES} bytes`,
    );
  }

  const rules: PreviewRule[] = [];
  const seenIds = new Set<string>();
  let defaultOutcome: PreviewOutcomeSpec | null = null;

  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const trimmed = lines[i]!.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue;

    const arrowIdx = trimmed.indexOf('->');
    if (arrowIdx === -1) {
      throw new PaymentPreviewError('SYNTAX_ERROR', 'expected "->" separating matcher and action', lineNo);
    }
    const lhs = trimmed.slice(0, arrowIdx).trim();
    const rhs = trimmed.slice(arrowIdx + 2).trim();

    if (lhs === 'default') {
      if (defaultOutcome !== null) {
        throw new PaymentPreviewError('DUPLICATE_RULE', 'duplicate default rule', lineNo);
      }
      defaultOutcome = parseOutcome(rhs, lineNo);
      continue;
    }

    const match = /^rule\s+(\S+)\s+when\s+(.+)$/.exec(lhs);
    if (!match) {
      throw new PaymentPreviewError(
        'SYNTAX_ERROR',
        'expected "rule <id> when <conditions> -> <action>" or "default -> <action>"',
        lineNo,
      );
    }
    const id = match[1]!;
    if (!RULE_ID_RE.test(id)) {
      throw new PaymentPreviewError('INVALID_RULE_ID', `invalid rule id "${id.slice(0, 32)}"`, lineNo);
    }
    if (seenIds.has(id)) {
      throw new PaymentPreviewError('DUPLICATE_RULE', `duplicate rule id "${id}"`, lineNo);
    }
    if (rules.length >= MAX_POLICY_RULES) {
      throw new PaymentPreviewError('POLICY_TOO_LARGE', `policy exceeds ${MAX_POLICY_RULES} rules`, lineNo);
    }
    seenIds.add(id);

    const conditions = parseConditions(match[2]!, lineNo);
    const outcome = parseOutcome(rhs, lineNo);
    rules.push({ id, conditions, ...outcome, line: lineNo });
  }

  if (rules.length === 0 && defaultOutcome === null) {
    throw new PaymentPreviewError('EMPTY_POLICY', 'policy must contain at least one rule or a default');
  }

  return {
    tenantId,
    rules,
    defaultOutcome: defaultOutcome ?? {
      action: 'auto_approve',
      requiredReviewers: 0,
      slaMs: null,
      reason: null,
    },
  };
}

async function sha256Hex(payload: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Deterministic SHA-256 digest of a parsed policy (ignores comments/line numbers).
 */
export async function paymentPreviewPolicyDigest(policy: PaymentPreviewPolicy): Promise<string> {
  const canonical = JSON.stringify({
    tenantId: policy.tenantId,
    rules: policy.rules.map((r) => ({
      id: r.id,
      conditions: {
        amountMinMinor: r.conditions.amountMinMinor ?? null,
        amountMaxMinor: r.conditions.amountMaxMinor ?? null,
        currency: r.conditions.currency ?? null,
        riskMin: r.conditions.riskMin ?? null,
        riskMax: r.conditions.riskMax ?? null,
        crossBorder: r.conditions.crossBorder ?? null,
        channel: r.conditions.channel ?? null,
      },
      action: r.action,
      requiredReviewers: r.requiredReviewers,
      slaMs: r.slaMs,
      reason: r.reason,
    })),
    defaultOutcome: policy.defaultOutcome,
  });
  return sha256Hex(canonical);
}

/**
 * Canonical SHA-256 digest over the immutable payment preview terms.
 * Reviewers bind their approval/rejection to this digest.
 */
export async function computePaymentPreviewDigest(
  fields: Pick<
    PaymentPreview,
    | 'previewId'
    | 'tenantId'
    | 'currency'
    | 'subtotalMinor'
    | 'feeMinor'
    | 'taxMinor'
    | 'totalMinor'
    | 'recipientId'
    | 'channel'
    | 'crossBorder'
    | 'riskScore'
    | 'reference'
    | 'createdAt'
    | 'expiresAt'
  >,
): Promise<string> {
  const canonical = JSON.stringify({
    previewId: fields.previewId,
    tenantId: fields.tenantId,
    currency: fields.currency,
    subtotalMinor: fields.subtotalMinor,
    feeMinor: fields.feeMinor,
    taxMinor: fields.taxMinor,
    totalMinor: fields.totalMinor,
    recipientId: fields.recipientId,
    channel: fields.channel,
    crossBorder: fields.crossBorder,
    riskScore: fields.riskScore,
    reference: fields.reference,
    createdAt: fields.createdAt,
    expiresAt: fields.expiresAt,
  });
  return sha256Hex(canonical);
}

function ruleMatches(rule: PreviewRule, totalMinor: number, input: PaymentPreviewInput): boolean {
  const c = rule.conditions;
  if (c.amountMinMinor !== undefined && totalMinor < c.amountMinMinor) return false;
  if (c.amountMaxMinor !== undefined && totalMinor > c.amountMaxMinor) return false;
  if (c.currency !== undefined && input.currency !== c.currency) return false;
  if (c.riskMin !== undefined && input.riskScore < c.riskMin) return false;
  if (c.riskMax !== undefined && input.riskScore > c.riskMax) return false;
  if (c.crossBorder !== undefined && input.crossBorder !== c.crossBorder) return false;
  if (c.channel !== undefined && input.channel !== c.channel) return false;
  return true;
}

function validatePreviewInput(input: PaymentPreviewInput, policy: PaymentPreviewPolicy): void {
  if (!input.previewId.trim()) {
    throw new PaymentPreviewError('INVALID_PREVIEW', 'previewId is required');
  }
  if (input.tenantId !== policy.tenantId) {
    throw new PaymentPreviewError('INVALID_TENANT', 'preview tenantId does not match policy tenantId');
  }
  if (!CURRENCY_RE.test(input.currency)) {
    throw new PaymentPreviewError('INVALID_PREVIEW', 'currency must be a 3-letter ISO code');
  }
  if (!Number.isSafeInteger(input.subtotalMinor) || input.subtotalMinor <= 0) {
    throw new PaymentPreviewError('INVALID_PREVIEW', 'subtotalMinor must be a positive safe integer');
  }
  if (!Number.isSafeInteger(input.feeMinor) || input.feeMinor < 0) {
    throw new PaymentPreviewError('INVALID_PREVIEW', 'feeMinor must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(input.taxMinor) || input.taxMinor < 0) {
    throw new PaymentPreviewError('INVALID_PREVIEW', 'taxMinor must be a non-negative safe integer');
  }
  if (!input.recipientId.trim()) {
    throw new PaymentPreviewError('INVALID_PREVIEW', 'recipientId is required');
  }
  if (!(PAYMENT_CHANNELS as readonly string[]).includes(input.channel)) {
    throw new PaymentPreviewError('INVALID_PREVIEW', 'unsupported payment channel');
  }
  if (!Number.isFinite(input.riskScore) || input.riskScore < 0 || input.riskScore > 100) {
    throw new PaymentPreviewError('INVALID_PREVIEW', 'riskScore must be between 0 and 100');
  }
  if (!Number.isFinite(input.createdAt) || input.createdAt <= 0) {
    throw new PaymentPreviewError('INVALID_PREVIEW', 'createdAt must be a positive timestamp');
  }
  const expiresAt = input.expiresAt ?? input.createdAt + DEFAULT_PREVIEW_TTL_MS;
  if (!Number.isFinite(expiresAt) || expiresAt <= input.createdAt) {
    throw new PaymentPreviewError('INVALID_PREVIEW', 'expiresAt must be strictly after createdAt');
  }
}

/**
 * Build a payment preview and evaluate it against the tenant's HITL review policy.
 */
export async function createPaymentPreview(
  policy: PaymentPreviewPolicy,
  input: PaymentPreviewInput,
  hooks?: PreviewObservabilityHooks,
): Promise<PaymentPreview> {
  validatePreviewInput(input, policy);

  const totalMinor = input.subtotalMinor + input.feeMinor + input.taxMinor;
  if (!Number.isSafeInteger(totalMinor)) {
    throw new PaymentPreviewError('INVALID_PREVIEW', 'totalMinor exceeds safe integer range');
  }

  let matchedRuleId = 'default';
  let outcome: PreviewOutcomeSpec = policy.defaultOutcome;
  for (const rule of policy.rules) {
    if (ruleMatches(rule, totalMinor, input)) {
      matchedRuleId = rule.id;
      outcome = rule;
      break;
    }
  }

  const expiresAt = input.expiresAt ?? input.createdAt + DEFAULT_PREVIEW_TTL_MS;
  const reference = input.reference?.trim() ? input.reference.trim() : null;
  const status: PreviewStatus =
    outcome.action === 'auto_approve'
      ? 'approved'
      : outcome.action === 'require_review'
        ? 'pending_review'
        : 'blocked';
  const reviewSlaAt =
    outcome.action === 'require_review' && outcome.slaMs !== null
      ? Math.min(input.createdAt + outcome.slaMs, expiresAt)
      : null;

  const previewDigest = await computePaymentPreviewDigest({
    previewId: input.previewId,
    tenantId: input.tenantId,
    currency: input.currency,
    subtotalMinor: input.subtotalMinor,
    feeMinor: input.feeMinor,
    taxMinor: input.taxMinor,
    totalMinor,
    recipientId: input.recipientId,
    channel: input.channel,
    crossBorder: input.crossBorder,
    riskScore: input.riskScore,
    reference,
    createdAt: input.createdAt,
    expiresAt,
  });

  const preview: PaymentPreview = {
    previewId: input.previewId,
    tenantId: input.tenantId,
    currency: input.currency,
    subtotalMinor: input.subtotalMinor,
    feeMinor: input.feeMinor,
    taxMinor: input.taxMinor,
    totalMinor,
    recipientId: input.recipientId,
    channel: input.channel,
    crossBorder: input.crossBorder,
    riskScore: input.riskScore,
    reference,
    matchedRuleId,
    action: outcome.action,
    status,
    requiredReviewers: outcome.requiredReviewers,
    blockReason: outcome.reason,
    createdAt: input.createdAt,
    reviewSlaAt,
    expiresAt,
    previewDigest,
    reviews: [],
  };

  hooks?.onMetric?.('payment_preview.created', 1, {
    tenantId: preview.tenantId,
    action: preview.action,
    status: preview.status,
  });
  hooks?.onLog?.('payment_preview.created', {
    previewId: preview.previewId,
    tenantId: preview.tenantId,
    matchedRuleId: preview.matchedRuleId,
    action: preview.action,
    status: preview.status,
    totalMinor: preview.totalMinor,
    currency: preview.currency,
  });
  hooks?.onTrace?.('payment_preview.evaluate', {
    previewId: preview.previewId,
    matchedRuleId: preview.matchedRuleId,
    requiredReviewers: preview.requiredReviewers,
  });

  return preview;
}

export interface SubmitReviewInput {
  reviewerId: string;
  decision: ReviewDecisionKind;
  expectedDigest: string;
  note?: string;
  decidedAt: number;
}

/**
 * Record a human reviewer's approve/reject decision on a pending payment preview.
 * Returns a new immutable `PaymentPreview` reflecting the updated state.
 */
export function recordReviewDecision(
  preview: PaymentPreview,
  review: SubmitReviewInput,
  hooks?: PreviewObservabilityHooks,
): PaymentPreview {
  if (!review.reviewerId.trim()) {
    throw new PaymentPreviewError('INVALID_PREVIEW', 'reviewerId is required');
  }
  if (preview.status !== 'pending_review') {
    throw new PaymentPreviewError(
      'UNAUTHORIZED_TRANSITION',
      `cannot review preview in "${preview.status}" state`,
    );
  }
  if (review.decidedAt >= preview.expiresAt) {
    throw new PaymentPreviewError('PREVIEW_EXPIRED', 'payment preview has expired');
  }
  if (review.expectedDigest !== preview.previewDigest) {
    throw new PaymentPreviewError(
      'DIGEST_MISMATCH',
      'expectedDigest does not match current previewDigest',
    );
  }
  if (preview.reviews.some((r) => r.reviewerId === review.reviewerId)) {
    throw new PaymentPreviewError(
      'DUPLICATE_REVIEWER',
      `reviewer "${review.reviewerId}" has already submitted a decision`,
    );
  }

  const entry: ReviewDecision = {
    reviewerId: review.reviewerId,
    decision: review.decision,
    note: review.note?.trim() ? review.note.trim() : null,
    decidedAt: review.decidedAt,
    digest: review.expectedDigest,
  };
  const reviews = [...preview.reviews, entry];

  let nextStatus: PreviewStatus = 'pending_review';
  if (review.decision === 'reject') {
    nextStatus = 'rejected';
  } else {
    const approvals = reviews.filter((r) => r.decision === 'approve').length;
    if (approvals >= preview.requiredReviewers) {
      nextStatus = 'approved';
    }
  }

  const updated: PaymentPreview = {
    ...preview,
    status: nextStatus,
    reviews,
  };

  hooks?.onMetric?.('payment_preview.review_recorded', 1, {
    tenantId: updated.tenantId,
    decision: review.decision,
    status: updated.status,
  });
  hooks?.onLog?.('payment_preview.review_recorded', {
    previewId: updated.previewId,
    reviewerId: review.reviewerId,
    decision: review.decision,
    status: updated.status,
    reviewCount: updated.reviews.length,
    requiredReviewers: updated.requiredReviewers,
  });
  hooks?.onTrace?.('payment_preview.review', {
    previewId: updated.previewId,
    decision: review.decision,
    status: updated.status,
  });

  return updated;
}

/**
 * Expire a pending preview if `now >= preview.expiresAt`.
 */
export function expirePreviewIfNeeded(preview: PaymentPreview, now: number): PaymentPreview {
  if (preview.status === 'pending_review' && now >= preview.expiresAt) {
    return { ...preview, status: 'expired' };
  }
  return preview;
}

/**
 * Execution gate: returns true iff the preview is approved, unexpired, and
 * has satisfied its required human reviewer quorum.
 */
export function canExecutePreview(preview: PaymentPreview, now: number): boolean {
  if (preview.status !== 'approved') return false;
  if (now >= preview.expiresAt) return false;
  if (preview.action === 'require_review') {
    const approvals = preview.reviews.filter(
      (r) => r.decision === 'approve' && r.digest === preview.previewDigest,
    ).length;
    return approvals >= preview.requiredReviewers;
  }
  return preview.action === 'auto_approve';
}
