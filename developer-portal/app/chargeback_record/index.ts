/**
 * Developer portal chargeback record API with resumable progress (#1735).
 *
 * Exposes read/resume/submit endpoints over plain Web API `Request`/`Response`
 * objects so the handlers run identically in Next.js route handlers and in
 * unit tests:
 *
 *   GET  /api/chargeback-records                     paginated list (operator)
 *   GET  /api/chargeback-records/:id/checkpoint      resumable progress state (operator)
 *   POST /api/chargeback-records/:id/evidence        append next numbered step (admin, idempotent)
 *   POST /api/chargeback-records/:id/submit          submit once all required evidence is ready (admin)
 *
 * Every decision emits a structured JSON `chargeback_portal.*` event carrying
 * `x-trace-id` / `x-request-id` correlation metadata and updates counters.
 */
import { createHash } from 'node:crypto';
import {
  ChargebackProgressError,
  ChargebackProgressTracker,
  buildChargebackCheckpoint,
  type ChargebackCheckpoint,
  type ChargebackEvidenceType,
  type ChargebackStatus,
} from '../../../backend/src/webhooks/chargeback_record.js';

export const MAX_CHARGEBACK_PORTAL_BODY_BYTES = 8 * 1024;
export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

export interface PortalActor {
  id: string;
  role: 'operator' | 'admin';
  stepUpVerified?: boolean;
}

export interface ChargebackPortalAuth {
  authenticate(request: Request): Promise<PortalActor | null>;
}

export interface ChargebackPortalEvents {
  emit(event: string, fields: Record<string, unknown>): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createChargebackPortalEvents(
  write: (line: string) => void = (line) => console.info(line),
): ChargebackPortalEvents {
  const counters = new Map<string, number>();
  return {
    emit(event, fields) {
      counters.set(event, (counters.get(event) ?? 0) + 1);
      try {
        write(JSON.stringify({ service: 'developer-portal-chargeback', event, ...fields }));
      } catch {
        // Observability writes must never disrupt portal requests.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

interface IdempotencyEntry {
  bodyDigest: string;
  status: number;
  body: Record<string, unknown>;
}

export interface ChargebackPortalDeps {
  tracker: ChargebackProgressTracker;
  auth: ChargebackPortalAuth;
  events?: ChargebackPortalEvents;
  idempotency?: Map<string, IdempotencyEntry>;
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function correlation(request: Request): Record<string, string> {
  const traceId = request.headers.get('x-trace-id');
  const requestId = request.headers.get('x-request-id');
  return {
    ...(traceId ? { traceId } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

async function requireRole(
  request: Request,
  deps: ChargebackPortalDeps,
  required: 'operator' | 'admin',
  events: ChargebackPortalEvents,
): Promise<{ actor: PortalActor } | { response: Response }> {
  const actor = await deps.auth.authenticate(request);
  if (!actor) {
    events.emit('chargeback_portal.unauthenticated', correlation(request));
    return { response: json(401, { error: { code: 'UNAUTHENTICATED', message: 'sign in required' } }) };
  }
  if (required === 'admin' && (actor.role !== 'admin' || actor.stepUpVerified === false)) {
    events.emit('chargeback_portal.forbidden', { ...correlation(request), actorId: actor.id, role: actor.role });
    return {
      response: json(403, {
        error: { code: 'FORBIDDEN', message: 'admin role with step-up authentication required' },
      }),
    };
  }
  return { actor };
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), 'utf8').toString('base64url');
}

function decodeCursor(raw: string | null): number | null {
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { offset?: unknown };
    if (typeof parsed.offset === 'number' && Number.isSafeInteger(parsed.offset) && parsed.offset >= 0) {
      return parsed.offset;
    }
    return null;
  } catch {
    return null;
  }
}

export async function listChargebackRecords(
  request: Request,
  deps: ChargebackPortalDeps,
): Promise<Response> {
  const events = deps.events ?? createChargebackPortalEvents();
  const authResult = await requireRole(request, deps, 'operator', events);
  if ('response' in authResult) return authResult.response;

  const url = new URL(request.url);
  const statusParam = url.searchParams.get('status') as ChargebackStatus | null;
  const merchantId = url.searchParams.get('merchantId') ?? undefined;
  const limitParam = url.searchParams.get('limit');
  const limit = limitParam ? Number(limitParam) : DEFAULT_PAGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    return json(422, { error: { code: 'INVALID_QUERY', message: `limit must be between 1 and ${MAX_PAGE_LIMIT}` } });
  }

  const offset = decodeCursor(url.searchParams.get('cursor'));
  if (offset === null) {
    return json(422, { error: { code: 'INVALID_CURSOR', message: 'malformed pagination cursor' } });
  }

  const all = await deps.tracker.store.list({
    ...(statusParam ? { status: statusParam } : {}),
    ...(merchantId ? { merchantId } : {}),
  });
  const page = all.slice(offset, offset + limit);
  const nextCursor = offset + limit < all.length ? encodeCursor(offset + limit) : null;

  events.emit('chargeback_portal.listed', {
    ...correlation(request),
    actorId: authResult.actor.id,
    count: page.length,
    total: all.length,
  });

  return json(200, {
    items: page.map((record) => ({
      chargebackId: record.chargebackId,
      paymentId: record.paymentId,
      merchantId: record.merchantId,
      reasonCode: record.reasonCode,
      amountMinor: record.amountMinor,
      currency: record.currency,
      checkpoint: buildChargebackCheckpoint(record),
    })),
    nextCursor,
    total: all.length,
  });
}

export async function getChargebackCheckpoint(
  request: Request,
  chargebackId: string,
  deps: ChargebackPortalDeps,
): Promise<Response> {
  const events = deps.events ?? createChargebackPortalEvents();
  const authResult = await requireRole(request, deps, 'operator', events);
  if ('response' in authResult) return authResult.response;

  try {
    const { record, checkpoint } = await deps.tracker.checkpoint(chargebackId);
    events.emit('chargeback_portal.checkpoint_read', {
      ...correlation(request),
      actorId: authResult.actor.id,
      chargebackId,
      nextSequence: checkpoint.nextSequence,
      status: checkpoint.status,
    });
    return json(200, {
      chargebackId: record.chargebackId,
      paymentId: record.paymentId,
      merchantId: record.merchantId,
      reasonCode: record.reasonCode,
      amountMinor: record.amountMinor,
      currency: record.currency,
      checkpoint,
      steps: record.steps,
    });
  } catch (error) {
    if (error instanceof ChargebackProgressError) {
      return json(error.status, { error: { code: error.code, message: error.message, ...error.details } });
    }
    throw error;
  }
}

export async function resumeChargebackEvidence(
  request: Request,
  chargebackId: string,
  deps: ChargebackPortalDeps,
): Promise<Response> {
  const events = deps.events ?? createChargebackPortalEvents();
  const authResult = await requireRole(request, deps, 'admin', events);
  if ('response' in authResult) return authResult.response;

  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_CHARGEBACK_PORTAL_BODY_BYTES) {
    return json(413, { error: { code: 'REQUEST_TOO_LARGE', message: 'request body too large' } });
  }

  const idempotencyKey = request.headers.get('idempotency-key')?.trim();
  if (!idempotencyKey || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return json(400, { error: { code: 'MISSING_IDEMPOTENCY_KEY', message: 'valid Idempotency-Key header required' } });
  }

  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(rawBody);
    if (typeof value !== 'object' || value === null) throw new Error('not object');
    parsed = value as Record<string, unknown>;
  } catch {
    return json(400, { error: { code: 'INVALID_JSON', message: 'invalid JSON request body' } });
  }

  const idemStore = deps.idempotency;
  const scopedKey = `${chargebackId}:${idempotencyKey}`;
  const bodyDigest = createHash('sha256').update(rawBody).digest('hex');
  const previous = idemStore?.get(scopedKey);
  if (previous) {
    if (previous.bodyDigest !== bodyDigest) {
      events.emit('chargeback_portal.idempotency_conflict', {
        ...correlation(request),
        actorId: authResult.actor.id,
        chargebackId,
      });
      return json(409, {
        error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Idempotency-Key reused with a different request body' },
      });
    }
    events.emit('chargeback_portal.replayed', {
      ...correlation(request),
      actorId: authResult.actor.id,
      chargebackId,
    });
    return json(previous.status, { ...previous.body, replayed: true });
  }

  try {
    const { checkpoint, duplicate } = await deps.tracker.attachEvidence({
      chargebackId,
      sequence: Number(parsed.sequence),
      evidenceType: String(parsed.evidenceType ?? '') as ChargebackEvidenceType,
      sha256: String(parsed.sha256 ?? ''),
      ...(typeof parsed.label === 'string' ? { label: parsed.label } : {}),
    });

    const responseBody: Record<string, unknown> = {
      chargebackId,
      duplicate,
      checkpoint: checkpoint as ChargebackCheckpoint,
    };
    idemStore?.set(scopedKey, { bodyDigest, status: 200, body: responseBody });
    events.emit('chargeback_portal.evidence_attached', {
      ...correlation(request),
      actorId: authResult.actor.id,
      chargebackId,
      nextSequence: checkpoint.nextSequence,
      ready: checkpoint.ready,
    });
    return json(200, responseBody);
  } catch (error) {
    if (error instanceof ChargebackProgressError) {
      events.emit('chargeback_portal.refused', {
        ...correlation(request),
        actorId: authResult.actor.id,
        chargebackId,
        code: error.code,
      });
      return json(error.status, { error: { code: error.code, message: error.message, ...error.details } });
    }
    throw error;
  }
}

export async function submitChargebackRecord(
  request: Request,
  chargebackId: string,
  deps: ChargebackPortalDeps,
): Promise<Response> {
  const events = deps.events ?? createChargebackPortalEvents();
  const authResult = await requireRole(request, deps, 'admin', events);
  if ('response' in authResult) return authResult.response;

  try {
    const { checkpoint, duplicate } = await deps.tracker.submit(chargebackId);
    events.emit('chargeback_portal.submitted', {
      ...correlation(request),
      actorId: authResult.actor.id,
      chargebackId,
      duplicate,
    });
    return json(200, { chargebackId, duplicate, checkpoint });
  } catch (error) {
    if (error instanceof ChargebackProgressError) {
      events.emit('chargeback_portal.refused', {
        ...correlation(request),
        actorId: authResult.actor.id,
        chargebackId,
        code: error.code,
      });
      return json(error.status, { error: { code: error.code, message: error.message, ...error.details } });
    }
    throw error;
  }
}
