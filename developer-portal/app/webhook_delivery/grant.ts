/**
 * Step-up grants for webhook delivery operations (#1831).
 *
 * Replaying or discarding a dead-lettered webhook delivery re-sends merchant
 * data or destroys it, so the edge job that performs it only acts on a grant
 * the portal minted *after* the operator passed the WebAuthn step-up gate.
 *
 * A grant is a compact HMAC-SHA256 token:
 *
 *   v1.<base64url(JSON claims)>.<base64url(HMAC(secret, "v1." + claims))>
 *
 * It is bound to the operator, the passkey that proved possession, the step-up
 * session, the exact action and delivery, and a one-time `jti`. It lives for
 * 60 seconds, so a leaked grant is useless for anything but the one operation
 * the operator just approved, and only once (the job remembers the `jti`).
 *
 * The worker side (`workers/src/jobs/webhook_delivery.ts`) verifies the same
 * format with Web Crypto.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { StepUpSession } from '@/lib/webauthn';

export const GRANT_VERSION = 'v1';
export const GRANT_ISSUER = 'agenticpay-developer-portal';
export const GRANT_AUDIENCE = 'agenticpay-webhook-delivery';
export const GRANT_TTL_SECONDS = 60;
export const MIN_GRANT_SECRET_LENGTH = 32;

export type WebhookDeliveryAction = 'replay' | 'discard';

export interface WebhookDeliveryGrantClaims {
  v: 1;
  iss: typeof GRANT_ISSUER;
  aud: typeof GRANT_AUDIENCE;
  /** Operator who approved the operation. */
  sub: string;
  /** Credential whose assertion minted the step-up session. */
  cred: string;
  /** Step-up session id. */
  sid: string;
  /** When the step-up assertion happened (seconds). */
  auth_time: number;
  act: WebhookDeliveryAction;
  /** Dead-lettered delivery the grant applies to. */
  dly: string;
  jti: string;
  iat: number;
  exp: number;
}

export class GrantConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GrantConfigError';
  }
}

export function readGrantSecret(env: Record<string, string | undefined> = process.env): string {
  const secret = env.WEBHOOK_DELIVERY_GRANT_SECRET?.trim();
  if (!secret || secret.length < MIN_GRANT_SECRET_LENGTH) {
    throw new GrantConfigError(
      `WEBHOOK_DELIVERY_GRANT_SECRET must be at least ${MIN_GRANT_SECRET_LENGTH} characters`,
    );
  }
  return secret;
}

export function mintWebhookDeliveryGrant(input: {
  secret: string;
  stepUp: StepUpSession;
  action: WebhookDeliveryAction;
  deliveryId: string;
  now: number;
}): { token: string; claims: WebhookDeliveryGrantClaims } {
  if (input.secret.length < MIN_GRANT_SECRET_LENGTH) {
    throw new GrantConfigError('Grant secret is too short');
  }
  const iat = Math.floor(input.now / 1000);
  const claims: WebhookDeliveryGrantClaims = {
    v: 1,
    iss: GRANT_ISSUER,
    aud: GRANT_AUDIENCE,
    sub: input.stepUp.operatorId,
    cred: input.stepUp.credentialId,
    sid: input.stepUp.sessionId,
    auth_time: Math.floor(input.stepUp.issuedAt / 1000),
    act: input.action,
    dly: input.deliveryId,
    jti: randomUUID(),
    iat,
    exp: iat + GRANT_TTL_SECONDS,
  };
  const payload = `${GRANT_VERSION}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
  const signature = createHmac('sha256', input.secret).update(payload).digest('base64url');
  return { token: `${payload}.${signature}`, claims };
}
