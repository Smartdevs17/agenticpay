/**
 * Process-wide provider routing state (#1833): tenant scopes from
 * `PROVIDER_ROUTING_SCOPES`, published plans and the abuse-report intake.
 * Plans and reports are in-memory, like the portal's step-up sessions.
 */
import { getPortalRuntime } from '@/app/admin/runtime';
import { AbuseReportIntake, createProviderRoutingEvents } from '../../../packages/plan-dsl/provider_routing';
import { readRoutingScopes, type ProviderRoutingDeps, type ProviderRoutingState } from './handlers';

let cached: ProviderRoutingState | null = null;

export function createProviderRoutingState(
  env: Record<string, string | undefined> = process.env,
): ProviderRoutingState {
  const scopes = readRoutingScopes(env.PROVIDER_ROUTING_SCOPES);
  const events = createProviderRoutingEvents();
  return {
    scopes,
    plans: new Map(),
    intake: new AbuseReportIntake((tenantId) => scopes.get(tenantId), { events }),
    events,
  };
}

export function getProviderRoutingDeps(): ProviderRoutingDeps {
  cached ??= createProviderRoutingState();
  return { ...getPortalRuntime(), routing: cached };
}
