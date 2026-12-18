import { handleResolve } from '../handlers';
import { getProviderRoutingDeps } from '../runtime';

export const runtime = 'nodejs';

/** Resolve the providers a payment would be routed to. */
export async function POST(request: Request): Promise<Response> {
  return handleResolve(request, getProviderRoutingDeps());
}
