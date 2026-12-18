import { getPortalRuntime } from '@/app/admin/runtime';
import { handleWebhookDelivery } from './handler';

export const runtime = 'nodejs';

/** Replay or discard a dead-lettered webhook delivery; requires a fresh step-up. */
export async function POST(request: Request): Promise<Response> {
  return handleWebhookDelivery(request, getPortalRuntime());
}
