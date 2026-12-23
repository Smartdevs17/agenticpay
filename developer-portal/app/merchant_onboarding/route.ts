import { handleOnboardingCommand, handleOnboardingStatus } from './handler';
import { getMerchantOnboardingDeps } from './runtime';

export const runtime = 'nodejs';

/** Start or resume a merchant's onboarding; requires a fresh step-up. */
export async function POST(request: Request): Promise<Response> {
  return handleOnboardingCommand(request, getMerchantOnboardingDeps());
}

/** Read a merchant's onboarding progress; requires an operator session. */
export async function GET(request: Request): Promise<Response> {
  return handleOnboardingStatus(request, getMerchantOnboardingDeps());
}
