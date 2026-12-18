import { handlePublishPlan } from '../handlers';
import { getProviderRoutingDeps } from '../runtime';

export const runtime = 'nodejs';

/** Publish a tenant's routing plan; requires a fresh step-up. */
export async function POST(request: Request): Promise<Response> {
  return handlePublishPlan(request, getProviderRoutingDeps());
}
