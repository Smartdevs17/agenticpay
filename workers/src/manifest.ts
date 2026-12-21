/**
 * Single source of truth for jobs run by the edge worker's cron trigger.
 * Keeping identifiers here prevents each worker entry point from inventing a
 * separate schedule or silently omitting a warm-up task.
 */

export interface WorkerJobDefinition {
  id: 'backend-warmup' | 'soroban-rpc-warmup' | 'direct-debit-mandate-audit' | 'fx-conversion-delivery' | 'session-event-retry';
  cron: '*/5 * * * *';
  enabled: boolean;
}

export const WORKER_JOB_MANIFEST: readonly WorkerJobDefinition[] = [
  { id: 'backend-warmup', cron: '*/5 * * * *', enabled: true },
  { id: 'soroban-rpc-warmup', cron: '*/5 * * * *', enabled: true },
  // Re-verifies the direct debit mandate audit chain incrementally (#1835).
  { id: 'direct-debit-mandate-audit', cron: '*/5 * * * *', enabled: true },
  // Delivers pending FX conversions idempotently (#1762).
  { id: 'fx-conversion-delivery', cron: '*/5 * * * *', enabled: true },
  // Sends session webhooks a refresh could not deliver (#1754).
  { id: 'session-event-retry', cron: '*/5 * * * *', enabled: true },
];
