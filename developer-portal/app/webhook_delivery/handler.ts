/**
 * Webhook delivery operations behind step-up WebAuthn (#1831).
 *
 * `POST /webhook_delivery` with `{ action: 'replay' | 'discard', deliveryId }`.
 *
 * 1. The admin gate requires a base operator session *and* a fresh WebAuthn
 *    step-up (401 / 403 otherwise). A stolen session cookie alone can no
 *    longer re-send or destroy merchant webhook deliveries.
 * 2. The body is validated strictly; anything else is a 400.
 * 3. A 60-second, single-use grant bound to the operator, passkey, action and
 *    delivery is minted and sent to the edge job, which refuses to act without
 *    it. The portal never calls the backend directly for these operations.
 *
 * Every outcome is emitted as a `webhook_delivery.*` security event with the
 * request's trace/request id, next to the gate's own `admin.access_*` events.
 */
import { z } from 'zod';
import { jsonResponse, requestCorrelation, requireAdminApi, type AdminGuardDeps } from '@/app/admin/guard';
import { GrantConfigError, mintWebhookDeliveryGrant, readGrantSecret } from './grant';

export const MAX_BODY_BYTES = 1024;

const requestSchema = z
  .object({
    action: z.enum(['replay', 'discard']),
    deliveryId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'expected a delivery id'),
  })
  .strict();

export type WebhookDeliveryRequest = z.infer<typeof requestSchema>;

export interface WebhookDeliveryDeps extends AdminGuardDeps {
  /** Edge job endpoint, e.g. `https://edge.agenticpay.dev/api/v1/webhook-delivery`. */
  jobUrl?: string;
  grantSecret?: string;
  fetcher?: typeof fetch;
}

/** Resolve the job URL and grant secret from the environment, failing closed. */
export function readWebhookDeliveryConfig(env: Record<string, string | undefined> = process.env) {
  const jobUrl = env.WEBHOOK_DELIVERY_JOB_URL?.trim();
  if (!jobUrl || !/^https?:\/\//.test(jobUrl)) {
    throw new GrantConfigError('WEBHOOK_DELIVERY_JOB_URL must be an http(s) URL');
  }
  return { jobUrl, grantSecret: readGrantSecret(env) };
}

async function readBody(request: Request): Promise<WebhookDeliveryRequest | 'too-large' | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return 'too-large';
  let text: string;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return 'too-large';
  try {
    const parsed = requestSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function handleWebhookDelivery(request: Request, deps: WebhookDeliveryDeps): Promise<Response> {
  const correlation = requestCorrelation(request.headers);

  // The gate runs first: an unauthenticated caller learns nothing about the body rules.
  const gate = await requireAdminApi(request, deps);
  if (!gate.ok) return gate.response;
  const { operatorId, stepUp } = gate;

  const body = await readBody(request);
  if (body === 'too-large' || body === null) {
    deps.events.emit({
      name: 'webhook_delivery.rejected',
      outcome: 'failure',
      operatorId,
      reason: body === 'too-large' ? 'BODY_TOO_LARGE' : 'INVALID_INPUT',
      ...correlation,
    });
    return body === 'too-large'
      ? jsonResponse(413, { error: 'BODY_TOO_LARGE', message: 'Request body is too large' })
      : jsonResponse(400, { error: 'INVALID_INPUT', message: 'Expected { action: "replay" | "discard", deliveryId }' });
  }

  let jobUrl: string;
  let token: string;
  let jti: string;
  try {
    const config =
      deps.jobUrl && deps.grantSecret
        ? { jobUrl: deps.jobUrl, grantSecret: deps.grantSecret }
        : readWebhookDeliveryConfig();
    jobUrl = config.jobUrl;
    const grant = mintWebhookDeliveryGrant({
      secret: config.grantSecret,
      stepUp,
      action: body.action,
      deliveryId: body.deliveryId,
      now: (deps.clock ?? { now: () => Date.now() }).now(),
    });
    token = grant.token;
    jti = grant.claims.jti;
  } catch (error) {
    deps.events.emit({
      name: 'webhook_delivery.failed',
      outcome: 'failure',
      operatorId,
      reason: error instanceof GrantConfigError ? 'NOT_CONFIGURED' : 'GRANT_FAILED',
      ...correlation,
    });
    return jsonResponse(503, { error: 'WEBHOOK_DELIVERY_UNAVAILABLE', message: 'Webhook delivery is not configured' });
  }

  deps.events.emit({
    name: 'webhook_delivery.authorized',
    outcome: 'success',
    operatorId,
    credentialId: stepUp.credentialId,
    reason: `${body.action}:${body.deliveryId}`,
    ...correlation,
  });

  let upstream: Response;
  try {
    upstream = await (deps.fetcher ?? fetch)(jobUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `StepUp ${token}`,
        'x-request-id': correlation.requestId ?? jti,
        ...(correlation.traceId ? { 'x-trace-id': correlation.traceId } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch {
    deps.events.emit({
      name: 'webhook_delivery.failed',
      outcome: 'failure',
      operatorId,
      reason: 'JOB_UNREACHABLE',
      ...correlation,
    });
    return jsonResponse(502, { error: 'WEBHOOK_DELIVERY_UNAVAILABLE', message: 'Webhook delivery job is unreachable' });
  }

  if (!upstream.ok) {
    deps.events.emit({
      name: 'webhook_delivery.failed',
      outcome: 'failure',
      operatorId,
      reason: `JOB_${upstream.status}`,
      ...correlation,
    });
  }
  const text = await upstream.text();
  return new Response(text, {
    status: upstream.status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
