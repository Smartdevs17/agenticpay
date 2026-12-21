/**
 * Merchant onboarding endpoints for the developer portal (#1732).
 *
 *   POST /merchant_onboarding  { action: 'start', merchant: { merchantId, legalName, country, contactEmail, webhookUrl? } }
 *   POST /merchant_onboarding  { action: 'resume', merchantId }
 *   GET  /merchant_onboarding?merchantId=...
 *
 * Starting or resuming onboarding creates payout accounts and API keys, so it
 * needs the admin area's fresh WebAuthn step-up; reading progress needs only an
 * operator session. The orchestration and its partial-failure rules live in
 * `ml-service/app/merchant_onboarding.ts`; this file supplies the concrete
 * steps (each one a call to the onboarding API) and maps reports to HTTP:
 *
 *   200  completed / completed_with_warnings
 *   202  partial: a required step failed for a retryable reason; resume later
 *   422  action_required: a required step was rejected; fix it, then resume
 *
 * The response always carries every step's status, so a client sees exactly
 * what was done and what is left.
 */
import { jsonResponse, requestCorrelation, requireAdminApi, requireOperator, type AdminGuardDeps } from '@/app/admin/guard';
import {
  MERCHANT_ONBOARDING_HTTP_STATUS,
  MerchantOnboardingError,
  OnboardingStepError,
  type MerchantOnboarding,
  type MerchantOnboardingEvents,
  type OnboardingOutcome,
  type OnboardingReport,
  type OnboardingStep,
} from '../../../ml-service/app/merchant_onboarding';

export const MAX_REQUEST_BYTES = 4 * 1024;
const RETRYABLE_HTTP = new Set([408, 425, 429]);

export class MerchantOnboardingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MerchantOnboardingConfigError';
  }
}

export interface OnboardingApiConfig {
  baseUrl: string;
  token: string;
  fetcher?: typeof fetch;
}

/** Read the onboarding API location and credential, failing closed. */
export function readOnboardingApiConfig(env: Record<string, string | undefined> = process.env): OnboardingApiConfig {
  const baseUrl = env.MERCHANT_ONBOARDING_API_URL?.trim().replace(/\/+$/, '');
  if (!baseUrl || !/^https:\/\//.test(baseUrl)) {
    throw new MerchantOnboardingConfigError('MERCHANT_ONBOARDING_API_URL must be an https URL');
  }
  const token = env.MERCHANT_ONBOARDING_API_TOKEN?.trim();
  if (!token || token.length < 16) {
    throw new MerchantOnboardingConfigError('MERCHANT_ONBOARDING_API_TOKEN must be at least 16 characters');
  }
  return { baseUrl, token };
}

/**
 * One onboarding step backed by `POST {baseUrl}/merchants/{merchantId}/onboarding/{stepId}`.
 * 2xx returns the step's references; 408/425/429/5xx and network errors are
 * retryable; any other status is a permanent rejection.
 */
function apiStep(config: OnboardingApiConfig, step: Omit<OnboardingStep, 'run'>): OnboardingStep {
  return {
    ...step,
    async run({ merchant, idempotencyKey, outputs, signal }) {
      const url = `${config.baseUrl}/merchants/${encodeURIComponent(merchant.merchantId)}/onboarding/${step.id}`;
      let response: Response;
      try {
        response = await (config.fetcher ?? fetch)(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${config.token}`,
            'idempotency-key': idempotencyKey,
          },
          body: JSON.stringify({ merchant, outputs }),
          signal,
        });
      } catch {
        throw new OnboardingStepError('UPSTREAM_UNREACHABLE', `${step.id} service is unreachable`, { retryable: true });
      }
      if (!response.ok) {
        const retryable = response.status >= 500 || RETRYABLE_HTTP.has(response.status);
        let detail = '';
        try {
          const body = (await response.json()) as { error?: unknown };
          if (typeof body.error === 'string') detail = `: ${body.error.slice(0, 120)}`;
        } catch {
          // A body is optional.
        }
        throw new OnboardingStepError(`HTTP_${response.status}`, `${step.id} returned ${response.status}${detail}`, { retryable });
      }
      const body: unknown = await response.json().catch(() => ({}));
      const output: Record<string, string> = {};
      if (typeof body === 'object' && body !== null) {
        for (const [key, value] of Object.entries(body)) if (typeof value === 'string') output[key] = value;
      }
      return output;
    },
  };
}

/**
 * The portal's onboarding plan. A webhook endpoint and branding are nice to
 * have, so their failure leaves the merchant live with a warning; the rest is
 * required before the merchant can take payments.
 */
export function createOnboardingSteps(config: OnboardingApiConfig): OnboardingStep[] {
  const webhook = apiStep(config, { id: 'webhook_endpoint', required: false, dependsOn: ['api_keys'] });
  return [
    apiStep(config, { id: 'profile', required: true }),
    apiStep(config, { id: 'kyb_verification', required: true, dependsOn: ['profile'], timeoutMs: 30_000 }),
    apiStep(config, { id: 'payout_account', required: true, dependsOn: ['kyb_verification'] }),
    apiStep(config, { id: 'api_keys', required: true, dependsOn: ['profile'] }),
    {
      ...webhook,
      // Nothing to register when the merchant gave no webhook URL.
      run: (context) => (context.merchant.webhookUrl ? webhook.run(context) : Promise.resolve({ configured: 'false' })),
    },
  ];
}

export interface MerchantOnboardingState {
  onboarding: MerchantOnboarding;
  events: MerchantOnboardingEvents;
}

/** `null` when the onboarding API is not configured: every call then answers 503. */
export type MerchantOnboardingDeps = AdminGuardDeps & { merchantOnboarding: MerchantOnboardingState | null };

const OUTCOME_STATUS: Record<OnboardingOutcome, number> = {
  completed: 200,
  completed_with_warnings: 200,
  partial: 202,
  action_required: 422,
};

function reportResponse(result: OnboardingReport): Response {
  return jsonResponse(OUTCOME_STATUS[result.outcome], result);
}

function errorResponse(error: unknown): Response {
  if (error instanceof MerchantOnboardingError) {
    return jsonResponse(MERCHANT_ONBOARDING_HTTP_STATUS[error.code], { error: error.code, message: error.message });
  }
  return jsonResponse(500, { error: 'INTERNAL', message: 'Merchant onboarding failed unexpectedly' });
}

function unavailable(): Response {
  return jsonResponse(503, { error: 'MERCHANT_ONBOARDING_UNAVAILABLE', message: 'Merchant onboarding is not configured' });
}

async function readJson(request: Request): Promise<Record<string, unknown> | 'too-large' | null> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) return 'too-large';
  let text: string;
  try {
    text = await request.text();
  } catch {
    return null;
  }
  if (new TextEncoder().encode(text).byteLength > MAX_REQUEST_BYTES) return 'too-large';
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function handleOnboardingCommand(request: Request, deps: MerchantOnboardingDeps): Promise<Response> {
  const gate = await requireAdminApi(request, deps);
  if (!gate.ok) return gate.response;
  if (!deps.merchantOnboarding) return unavailable();
  const { onboarding } = deps.merchantOnboarding;
  const { traceId } = requestCorrelation(request.headers);

  const body = await readJson(request);
  if (body === 'too-large') return jsonResponse(413, { error: 'BODY_TOO_LARGE', message: 'Request body is too large' });
  try {
    if (body?.action === 'start' && Object.keys(body).length === 2) {
      return reportResponse(await onboarding.start(body.merchant, { traceId }));
    }
    if (body?.action === 'resume' && Object.keys(body).length === 2) {
      return reportResponse(await onboarding.resume(body.merchantId, { traceId }));
    }
  } catch (error) {
    return errorResponse(error);
  }
  return jsonResponse(400, {
    error: 'INVALID_INPUT',
    message: 'Expected { action: "start", merchant } or { action: "resume", merchantId }',
  });
}

export async function handleOnboardingStatus(request: Request, deps: MerchantOnboardingDeps): Promise<Response> {
  const gate = await requireOperator(request, deps);
  if (!gate.ok) return gate.response;
  if (!deps.merchantOnboarding) return unavailable();
  try {
    const merchantId = new URL(request.url).searchParams.get('merchantId');
    const result = await deps.merchantOnboarding.onboarding.status(merchantId);
    if (!result) return jsonResponse(404, { error: 'MERCHANT_NOT_FOUND', message: `No onboarding for ${merchantId}` });
    return jsonResponse(200, result);
  } catch (error) {
    return errorResponse(error);
  }
}
