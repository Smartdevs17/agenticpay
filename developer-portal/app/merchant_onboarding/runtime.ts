/**
 * Process-wide merchant onboarding state (#1732). Progress is in-memory, like
 * the portal's step-up sessions; the downstream onboarding API deduplicates
 * repeated step calls by their idempotency key.
 */
import { getPortalRuntime } from '@/app/admin/runtime';
import { createMerchantOnboarding, createMerchantOnboardingEvents } from '../../../ml-service/app/merchant_onboarding';
import {
  MerchantOnboardingConfigError,
  createOnboardingSteps,
  readOnboardingApiConfig,
  type MerchantOnboardingDeps,
  type MerchantOnboardingState,
} from './handler';

let cached: MerchantOnboardingState | null | undefined;

export function createMerchantOnboardingState(
  env: Record<string, string | undefined> = process.env,
): MerchantOnboardingState | null {
  let config;
  try {
    config = readOnboardingApiConfig(env);
  } catch (error) {
    if (error instanceof MerchantOnboardingConfigError) {
      console.warn(JSON.stringify({ service: 'merchant-onboarding', event: 'merchant_onboarding.not_configured', reason: error.message }));
      return null;
    }
    throw error;
  }
  const events = createMerchantOnboardingEvents();
  return { onboarding: createMerchantOnboarding({ steps: createOnboardingSteps(config), events }), events };
}

export function getMerchantOnboardingDeps(): MerchantOnboardingDeps {
  if (cached === undefined) cached = createMerchantOnboardingState();
  return { ...getPortalRuntime(), merchantOnboarding: cached };
}
