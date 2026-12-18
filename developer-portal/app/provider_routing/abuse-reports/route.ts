import { handleAbuseReport } from '../handlers';
import { getProviderRoutingDeps } from '../runtime';

export const runtime = 'nodejs';

/** File an abuse report against a provider for a tenant. */
export async function POST(request: Request): Promise<Response> {
  return handleAbuseReport(request, getProviderRoutingDeps());
}
