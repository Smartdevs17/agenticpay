/**
 * Express-compatible middleware for loyalty credit operator overrides (#1737).
 *
 * Enforces:
 * 1. Authenticated principal (`req.user.id` and allowed role in
 *    `admin | owner | ops_override`).
 * 2. Mandatory override justification headers (`x-override-reason` >= 8 chars,
 *    `x-override-ticket`, and `idempotency-key`).
 * 3. Optional per-middleware hard override amount ceiling.
 * 4. Structured `loyalty_credit.override_*` telemetry with request correlation.
 */
import {
  LoyaltyCreditError,
  LoyaltyCreditLedger,
  OPERATOR_OVERRIDE_ROLES,
  verifyOverrideAuditChain,
  type LoyaltyCreditEvents,
  type OperatorOverrideAction,
  type OperatorOverrideRole,
} from '../webhooks/loyalty_credit/index.js';

export interface LoyaltyPrincipal {
  id: string;
  role: string;
  tenantId?: string;
}

export interface VerifiedOverrideContext {
  operatorId: string;
  operatorRole: OperatorOverrideRole;
  reason: string;
  ticketRef: string;
  idempotencyKey: string;
  correlationId?: string;
}

export interface LoyaltyMiddlewareRequest {
  headers: Record<string, string | string[] | undefined>;
  body?: Record<string, unknown>;
  user?: LoyaltyPrincipal;
  requestId?: string;
  loyaltyOverride?: VerifiedOverrideContext;
}

export interface LoyaltyMiddlewareResponse {
  status(code: number): LoyaltyMiddlewareResponse;
  json(payload: Record<string, unknown>): void;
}

export type LoyaltyNextFunction = (err?: unknown) => void;

const ALLOWED_ROLES = new Set<string>(OPERATOR_OVERRIDE_ROLES);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function readHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== lower) continue;
    if (typeof v === 'string') return v.trim();
    if (Array.isArray(v) && typeof v[0] === 'string') return v[0].trim();
  }
  return undefined;
}

export interface OperatorOverrideMiddlewareOptions {
  events?: LoyaltyCreditEvents;
  maxOverrideMinor?: number;
}

/**
 * Middleware guarding operator-override endpoints for loyalty credits.
 * Populates `req.loyaltyOverride` on success or terminates with 401/403/422.
 */
export function requireLoyaltyOperatorOverride(
  options: OperatorOverrideMiddlewareOptions = {},
) {
  return function loyaltyOperatorOverrideMiddleware(
    req: LoyaltyMiddlewareRequest,
    res: LoyaltyMiddlewareResponse,
    next: LoyaltyNextFunction,
  ): void {
    const correlationId =
      req.requestId ?? readHeader(req.headers, 'x-request-id') ?? readHeader(req.headers, 'x-trace-id');

    if (!req.user || !SAFE_ID.test(req.user.id)) {
      options.events?.emit('loyalty_credit.override_denied', {
        reason: 'unauthenticated',
        correlationId,
      });
      res.status(401).json({
        error: { code: 'UNAUTHENTICATED', message: 'authenticated operator session required' },
      });
      return;
    }

    if (!ALLOWED_ROLES.has(req.user.role)) {
      options.events?.emit('loyalty_credit.override_denied', {
        operatorId: req.user.id,
        role: req.user.role,
        reason: 'forbidden_role',
        correlationId,
      });
      res.status(403).json({
        error: {
          code: 'OVERRIDE_FORBIDDEN',
          message: `role "${req.user.role}" cannot perform loyalty credit overrides`,
        },
      });
      return;
    }

    const reason =
      readHeader(req.headers, 'x-override-reason') ??
      (typeof req.body?.reason === 'string' ? req.body.reason.trim() : '');
    const ticketRef =
      readHeader(req.headers, 'x-override-ticket') ??
      (typeof req.body?.ticketRef === 'string' ? req.body.ticketRef.trim() : '');
    const idempotencyKey = readHeader(req.headers, 'idempotency-key') ?? '';

    if (reason.length < 8 || reason.length > 240) {
      options.events?.emit('loyalty_credit.override_denied', {
        operatorId: req.user.id,
        reason: 'invalid_override_reason',
        correlationId,
      });
      res.status(422).json({
        error: { code: 'INVALID_INPUT', message: 'x-override-reason must be 8-240 characters' },
      });
      return;
    }

    if (!SAFE_ID.test(ticketRef)) {
      options.events?.emit('loyalty_credit.override_denied', {
        operatorId: req.user.id,
        reason: 'missing_ticket_ref',
        correlationId,
      });
      res.status(422).json({
        error: { code: 'INVALID_INPUT', message: 'valid x-override-ticket header is required' },
      });
      return;
    }

    if (!SAFE_ID.test(idempotencyKey)) {
      options.events?.emit('loyalty_credit.override_denied', {
        operatorId: req.user.id,
        reason: 'missing_idempotency_key',
        correlationId,
      });
      res.status(400).json({
        error: { code: 'INVALID_INPUT', message: 'valid Idempotency-Key header is required' },
      });
      return;
    }

    if (
      options.maxOverrideMinor !== undefined &&
      req.body?.amountMinor !== undefined &&
      Number(req.body.amountMinor) > options.maxOverrideMinor
    ) {
      options.events?.emit('loyalty_credit.override_denied', {
        operatorId: req.user.id,
        reason: 'override_limit_exceeded',
        limit: options.maxOverrideMinor,
        correlationId,
      });
      res.status(422).json({
        error: {
          code: 'OVERRIDE_LIMIT_EXCEEDED',
          message: `amountMinor exceeds middleware override ceiling ${options.maxOverrideMinor}`,
        },
      });
      return;
    }

    req.loyaltyOverride = {
      operatorId: req.user.id,
      operatorRole: req.user.role as OperatorOverrideRole,
      reason,
      ticketRef,
      idempotencyKey,
      ...(correlationId ? { correlationId } : {}),
    };
    options.events?.emit('loyalty_credit.override_authorized', {
      operatorId: req.user.id,
      role: req.user.role,
      ticketRef,
      correlationId,
    });
    next();
  };
}

/**
 * Handler executing an operator override after `requireLoyaltyOperatorOverride`
 * has verified credentials and metadata.
 */
export function createLoyaltyOverrideExecutor(ledger: LoyaltyCreditLedger) {
  return function executeLoyaltyOverride(
    req: LoyaltyMiddlewareRequest,
    res: LoyaltyMiddlewareResponse,
  ): void {
    const ctx = req.loyaltyOverride;
    if (!ctx) {
      res.status(403).json({
        error: { code: 'OVERRIDE_FORBIDDEN', message: 'operator override middleware was not satisfied' },
      });
      return;
    }

    const body = req.body ?? {};
    try {
      const result = ledger.applyOperatorOverride({
        tenantId: String(body.tenantId ?? req.user?.tenantId ?? ''),
        customerId: String(body.customerId ?? ''),
        action: String(body.action ?? '') as OperatorOverrideAction,
        ...(typeof body.creditId === 'string' ? { creditId: body.creditId } : {}),
        ...(body.amountMinor !== undefined ? { amountMinor: Number(body.amountMinor) } : {}),
        currency: String(body.currency ?? ''),
        ...(body.newExpiresAt !== undefined ? { newExpiresAt: Number(body.newExpiresAt) } : {}),
        operatorId: ctx.operatorId,
        operatorRole: ctx.operatorRole,
        reason: ctx.reason,
        ticketRef: ctx.ticketRef,
        idempotencyKey: ctx.idempotencyKey,
        ...(ctx.correlationId ? { correlationId: ctx.correlationId } : {}),
      });
      res.status(200).json({
        override: result.override,
        grant: result.grant,
        balanceMinor: result.balanceMinor,
        replayed: result.replayed,
        auditChainValid: verifyOverrideAuditChain(ledger.listOverrideAudit()),
      });
    } catch (error) {
      if (error instanceof LoyaltyCreditError) {
        res.status(error.status).json({
          error: { code: error.code, message: error.message, ...error.details },
        });
        return;
      }
      throw error;
    }
  };
}
