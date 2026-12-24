/**
 * backend/src/middleware/enforce.ts
 *
 * Express Policy Enforcement Point (PEP) for AgenticPay (#1628).
 *
 * Consumes `PolicyDecision` objects produced by `../services/policyEval.js`
 * without embedding domain rule logic in the middleware layer:
 *  - Extracts canonical `PolicyEvaluationInput` from the HTTP request.
 *  - Executes obligations (`audit_log`, `rate_limit_header`, `redact_fields`,
 *    `require_step_up_mfa`, or custom obligation handlers) before permitting
 *    downstream handlers.
 *  - Supports `'enforce'` and `'dry_run'` rollout modes and configurable
 *    fail-closed / fail-open handling for `'indeterminate'` decisions.
 *  - Translates denials into AgenticPay `AppError` instances for unified
 *    error-envelope formatting.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import {
  type PolicyDecision,
  type PolicyEvaluationInput,
  type PolicyEvaluator,
  type PolicyLogger,
  type PolicyMetrics,
  type PolicyObligation,
  type PolicyResource,
  type PolicySubject,
  type PolicyTracer,
} from '../services/policyEval.js';
import { AppError } from './errorHandler.js';
import { REQUEST_ID_HEADER } from './requestId.js';

export type EnforcementMode = 'enforce' | 'dry_run';

export interface ObligationExecutionResult {
  readonly fulfilled: boolean;
  readonly reason?: string;
  readonly statusCode?: number;
  readonly errorCode?: string;
}

export type ObligationHandler = (
  obligation: PolicyObligation,
  context: {
    readonly req: Request;
    readonly res: Response;
    readonly input: PolicyEvaluationInput;
    readonly decision: PolicyDecision;
  }
) => Promise<ObligationExecutionResult | void> | ObligationExecutionResult | void;

export interface PolicyAuditEvent {
  readonly requestId: string;
  readonly decisionId: string;
  readonly subjectId: string;
  readonly tenantId?: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId?: string;
  readonly effect: PolicyDecision['effect'];
  readonly allowed: boolean;
  readonly mode: EnforcementMode;
  readonly reasonCodes: readonly string[];
  readonly obligationId?: string;
}

export interface PolicyEnforcementOptions {
  /** Domain action name or dynamic extractor (defaults to `<METHOD>:<path>`). */
  readonly action?: string | ((req: Request) => string);
  /** Resource descriptor or dynamic extractor from the Express request. */
  readonly resource?:
    | PolicyResource
    | ((req: Request) => PolicyResource);
  /** Optional custom full input resolver overriding default header/request extraction. */
  readonly resolveInput?: (req: Request) => PolicyEvaluationInput;
  /** `'enforce'` blocks denied requests; `'dry_run'` records telemetry and calls `next()`. */
  readonly mode?: EnforcementMode;
  /** When `true` (default), `'indeterminate'` decisions and failed mandatory obligations deny. */
  readonly failClosed?: boolean;
  /** Emit `X-Policy-Decision`, `X-Policy-Version`, and `X-Policy-Reason` headers (default: true). */
  readonly attachHeaders?: boolean;
  /** Pluggable obligation handlers keyed by `obligation.type` or `obligation.id`. */
  readonly obligationHandlers?: Readonly<Record<string, ObligationHandler>>;
  /** Optional audit sink invoked by `audit_log` obligations and denied requests. */
  readonly onAuditEvent?: (event: PolicyAuditEvent) => Promise<void> | void;
  readonly metrics?: PolicyMetrics;
  readonly logger?: PolicyLogger;
  readonly tracer?: PolicyTracer;
}

export const POLICY_DECISION_HEADER = 'x-policy-decision';
export const POLICY_VERSION_HEADER = 'x-policy-version';
export const POLICY_REASON_HEADER = 'x-policy-reason';
export const POLICY_DRY_RUN_HEADER = 'x-policy-dry-run';

interface AuthenticatedRequestLike extends Request {
  user?: {
    id?: string;
    tenantId?: string;
    roles?: readonly string[];
    scopes?: readonly string[];
    tier?: string;
    mfaVerified?: boolean;
  };
  agentContext?: {
    agentId?: string;
    tenantId?: string;
    scopes?: readonly string[];
  };
}

function parseCsvHeader(value: string | string[] | undefined): readonly string[] {
  const raw = Array.isArray(value) ? value.join(',') : value;
  if (!raw) return [];
  return raw
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

function readHeaderString(req: Request, key: string): string | undefined {
  const val = req.headers[key];
  if (typeof val === 'string' && val.trim().length > 0) {
    return val.trim();
  }
  if (Array.isArray(val) && val[0]?.trim()) {
    return val[0].trim();
  }
  return undefined;
}

/** Extract canonical `PolicySubject` from authenticated request state or headers. */
export function extractSubjectFromRequest(req: Request): PolicySubject {
  const authReq = req as AuthenticatedRequestLike;
  const id =
    authReq.user?.id ??
    authReq.agentContext?.agentId ??
    readHeaderString(req, 'x-user-id') ??
    readHeaderString(req, 'x-agent-id') ??
    'anonymous';

  const tenantId =
    authReq.user?.tenantId ??
    authReq.agentContext?.tenantId ??
    readHeaderString(req, 'x-tenant-id');

  const roles =
    authReq.user?.roles && authReq.user.roles.length > 0
      ? authReq.user.roles
      : parseCsvHeader(req.headers['x-user-roles']);

  const scopes =
    authReq.user?.scopes ??
    authReq.agentContext?.scopes ??
    parseCsvHeader(req.headers['x-user-scopes']);

  return Object.freeze({
    id,
    tenantId,
    roles: Object.freeze([...roles]),
    scopes: Object.freeze([...scopes]),
    tier: authReq.user?.tier ?? readHeaderString(req, 'x-tenant-tier'),
  });
}

function resolveInputFromRequest(
  req: Request,
  options: PolicyEnforcementOptions
): PolicyEvaluationInput {
  if (options.resolveInput) {
    return options.resolveInput(req);
  }
  const authReq = req as AuthenticatedRequestLike;
  const subject = extractSubjectFromRequest(req);
  const action =
    typeof options.action === 'function'
      ? options.action(req)
      : options.action ?? `${req.method.toUpperCase()}:${req.baseUrl || ''}${req.path || '/'}`;

  const resource: PolicyResource =
    typeof options.resource === 'function'
      ? options.resource(req)
      : options.resource ?? {
          type: 'http_route',
          id: typeof req.params?.id === 'string' ? req.params.id : undefined,
          tenantId: subject.tenantId,
        };

  const amountHeader = readHeaderString(req, 'x-amount-minor');
  const bodyObj =
    req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : undefined;
  const rawAmount =
    typeof bodyObj?.amountMinor === 'number'
      ? bodyObj.amountMinor
      : amountHeader !== undefined
        ? Number(amountHeader)
        : undefined;

  const quotaHeader = readHeaderString(req, 'x-quota-remaining');
  const mfaHeader = readHeaderString(req, 'x-mfa-verified');

  return {
    requestId: readHeaderString(req, REQUEST_ID_HEADER),
    subject,
    action,
    resource,
    environment: {
      ipAddress: req.ip,
      region: readHeaderString(req, 'x-region'),
      amountMinor: typeof rawAmount === 'number' && Number.isFinite(rawAmount) ? rawAmount : undefined,
      currency:
        typeof bodyObj?.currency === 'string'
          ? bodyObj.currency
          : readHeaderString(req, 'x-currency'),
      mfaVerified: authReq.user?.mfaVerified ?? mfaHeader === 'true',
      quotaRemaining:
        quotaHeader !== undefined && Number.isFinite(Number(quotaHeader))
          ? Number(quotaHeader)
          : undefined,
    },
  };
}

async function runBuiltInOrCustomObligations(
  req: Request,
  res: Response,
  input: PolicyEvaluationInput,
  decision: PolicyDecision,
  mode: EnforcementMode,
  options: PolicyEnforcementOptions
): Promise<ObligationExecutionResult> {
  for (const obligation of decision.obligations) {
    const custom =
      options.obligationHandlers?.[obligation.id] ??
      options.obligationHandlers?.[obligation.type];

    if (custom) {
      const result = await custom(obligation, { req, res, input, decision });
      if (result && !result.fulfilled && obligation.mandatory !== false) {
        return result;
      }
      continue;
    }

    if (obligation.type === 'rate_limit_header') {
      const headerName = String(obligation.params?.header ?? 'x-policy-rate-tier');
      const headerValue = String(obligation.params?.value ?? 'standard');
      res.setHeader(headerName, headerValue);
    } else if (obligation.type === 'redact_fields') {
      const fields = Array.isArray(obligation.params?.fields) ? obligation.params.fields : [];
      const existing = Array.isArray(res.locals.redactedFields) ? res.locals.redactedFields : [];
      res.locals.redactedFields = [...new Set([...existing, ...fields])];
    } else if (obligation.type === 'audit_log') {
      await options.onAuditEvent?.({
        requestId: input.requestId ?? 'unknown',
        decisionId: decision.decisionId,
        subjectId: input.subject.id,
        tenantId: input.subject.tenantId,
        action: input.action,
        resourceType: input.resource.type,
        resourceId: input.resource.id,
        effect: decision.effect,
        allowed: decision.allowed,
        mode,
        reasonCodes: decision.reasonCodes,
        obligationId: obligation.id,
      });
    } else if (obligation.type === 'require_step_up_mfa') {
      if (input.environment?.mfaVerified !== true && obligation.mandatory !== false) {
        return {
          fulfilled: false,
          reason: 'Step-up MFA verification required by policy obligation',
          statusCode: 401,
          errorCode: 'ERR_AUTH_STEP_UP_REQUIRED',
        };
      }
    }
  }
  return { fulfilled: true };
}

/**
 * Express middleware factory separating policy evaluation from HTTP enforcement.
 */
export function enforcePolicy(
  evaluator: PolicyEvaluator,
  options: PolicyEnforcementOptions = {}
): RequestHandler {
  const mode: EnforcementMode = options.mode ?? 'enforce';
  const failClosed = options.failClosed ?? true;
  const attachHeaders = options.attachHeaders ?? true;

  return async function policyEnforcementMiddleware(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    const span = options.tracer?.startSpan('policy.enforce', { mode });
    try {
      const input = resolveInputFromRequest(req, options);
      const decision = evaluator.evaluate(input);
      res.locals.policyDecision = decision;

      if (attachHeaders) {
        res.setHeader(POLICY_DECISION_HEADER, decision.effect);
        res.setHeader(POLICY_VERSION_HEADER, decision.policyVersion);
        res.setHeader(POLICY_REASON_HEADER, decision.reasonCodes.join(','));
      }

      const obligationOutcome = await runBuiltInOrCustomObligations(
        req,
        res,
        input,
        decision,
        mode,
        options
      );

      let effectiveAllowed = decision.allowed && obligationOutcome.fulfilled;
      if (decision.effect === 'indeterminate' && !failClosed) {
        effectiveAllowed = true;
      }

      options.metrics?.increment?.('policy.enforce.total', {
        mode,
        effect: decision.effect,
        outcome: effectiveAllowed ? 'allow' : 'deny',
      });

      if (effectiveAllowed) {
        options.logger?.info?.('policy.enforce.allowed', {
          decisionId: decision.decisionId,
          action: input.action,
          subjectId: input.subject.id,
          mode,
        });
        next();
        return;
      }

      if (mode === 'dry_run') {
        if (attachHeaders) {
          res.setHeader(POLICY_DRY_RUN_HEADER, 'would-deny');
        }
        options.metrics?.increment?.('policy.enforce.dry_run_would_deny', {
          action: input.action,
        });
        options.logger?.warn?.('policy.enforce.dry_run_would_deny', {
          decisionId: decision.decisionId,
          action: input.action,
          subjectId: input.subject.id,
          reasonCodes: decision.reasonCodes,
        });
        next();
        return;
      }

      options.metrics?.increment?.('policy.enforce.denied', {
        effect: decision.effect,
      });
      options.logger?.warn?.('policy.enforce.denied', {
        decisionId: decision.decisionId,
        action: input.action,
        subjectId: input.subject.id,
        reasonCodes: decision.reasonCodes,
      });

      if (!obligationOutcome.fulfilled) {
        next(
          new AppError(
            obligationOutcome.statusCode ?? 403,
            obligationOutcome.reason ?? 'Policy obligation could not be fulfilled',
            obligationOutcome.errorCode ?? 'ERR_POLICY_OBLIGATION_FAILED',
            { decisionId: decision.decisionId, reasonCodes: decision.reasonCodes }
          )
        );
        return;
      }

      if (decision.effect === 'indeterminate') {
        next(
          new AppError(
            503,
            'Policy evaluation encountered an indeterminate state',
            'ERR_POLICY_INDETERMINATE',
            { decisionId: decision.decisionId, errorMessage: decision.errorMessage }
          )
        );
        return;
      }

      next(
        new AppError(
          403,
          `Policy denied action '${input.action}' on '${input.resource.type}'`,
          'ERR_POLICY_DENIED',
          { decisionId: decision.decisionId, reasonCodes: decision.reasonCodes }
        )
      );
    } catch (err) {
      options.metrics?.increment?.('policy.enforce.exception');
      span?.recordException?.(err);
      next(
        err instanceof AppError
          ? err
          : new AppError(500, 'Policy enforcement failure', 'ERR_POLICY_ENFORCEMENT_FAILURE')
      );
    } finally {
      span?.end();
    }
  };
}
