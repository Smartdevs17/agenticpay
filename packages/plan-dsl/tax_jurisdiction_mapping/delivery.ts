/**
 * Idempotent delivery of published tax mapping plans (#1752).
 *
 * When a tenant publishes a plan, every configured target (the backend tax
 * service, an ERP connector, ...) must receive it exactly once, even when the
 * publish request is retried, the same plan is published twice, two operators
 * publish at the same moment or a target times out half way.
 *
 * - Each (tenant, plan digest, target) has a deterministic idempotency key,
 *   sent as the `Idempotency-Key` header. A target that sees the key twice can
 *   drop the copy; `409` from a target is treated as "already have it".
 * - The ledger remembers delivered keys, so re-delivering a plan that already
 *   reached a target is skipped without a request.
 * - Concurrent deliveries of the same key share one in-flight attempt.
 * - Network errors, `408`, `429` and `5xx` are retried with exponential
 *   backoff; other `4xx` answers are permanent and not retried.
 */

export const TAX_MAPPING_DELIVERY_VERSION = 1;

export interface TaxMappingDeliveryTarget {
  id: string;
  url: string;
}

export interface TaxMappingDeliveryPayload {
  version: typeof TAX_MAPPING_DELIVERY_VERSION;
  tenantId: string;
  planDigest: string;
  publishedBy: string;
  mappings: unknown;
}

export interface TaxMappingDeliveryRequest {
  target: TaxMappingDeliveryTarget;
  idempotencyKey: string;
  payload: TaxMappingDeliveryPayload;
}

/** Sends one request; resolves with the HTTP status or rejects on a network error. */
export type TaxMappingSender = (request: TaxMappingDeliveryRequest) => Promise<{ status: number }>;

export type TaxMappingDeliveryStatus = 'delivered' | 'duplicate' | 'failed';

export interface TaxMappingDeliveryOutcome {
  targetId: string;
  idempotencyKey: string;
  status: TaxMappingDeliveryStatus;
  attempts: number;
  /** Last HTTP status, or null after a network error. */
  lastStatus: number | null;
  /** Set when `status` is `failed`. */
  reason?: 'permanent' | 'retries_exhausted';
}

/** Delivery events, plus the publish/resolve events the portal emits on the same sink. */
export type TaxMappingDeliveryEventName =
  | 'tax_mapping.published'
  | 'tax_mapping.publish_replayed'
  | 'tax_mapping.publish_rejected'
  | 'tax_mapping.resolved'
  | 'tax_mapping.delivery_succeeded'
  | 'tax_mapping.delivery_skipped'
  | 'tax_mapping.delivery_retried'
  | 'tax_mapping.delivery_failed';

export interface TaxMappingDeliveryEvents {
  emit(event: { name: TaxMappingDeliveryEventName; [key: string]: unknown }): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createTaxMappingDeliveryEvents(
  write: (line: string) => void = (line) => console.info(line),
): TaxMappingDeliveryEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const key = event.reason ? `${event.name}.${String(event.reason)}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'tax-mapping-delivery', event: name, ...fields }));
      } catch {
        // Observability must never break delivery.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

const TARGET_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const HEX64 = /^[0-9a-f]{64}$/;

async function sha256Hex(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Same tenant, plan and target always give the same key. */
export async function taxMappingDeliveryKey(tenantId: string, planDigest: string, targetId: string): Promise<string> {
  if (!HEX64.test(planDigest)) throw new Error('planDigest must be 64 lowercase hex characters');
  return `txm_${(await sha256Hex(JSON.stringify(['tax-mapping-delivery.v1', tenantId, planDigest, targetId]))).slice(0, 40)}`;
}

/**
 * Parse `TAX_MAPPING_DELIVERY_TARGETS`, e.g.
 * `backend=https://api.example.com/v1/tax/mappings,erp=https://erp.example.com/hooks/tax`.
 * Targets must use https, except for localhost during development.
 */
export function parseTaxMappingTargets(value: string | undefined): TaxMappingDeliveryTarget[] {
  const targets: TaxMappingDeliveryTarget[] = [];
  for (const entry of (value ?? '').split(',')) {
    if (!entry.trim()) continue;
    const separator = entry.indexOf('=');
    const id = separator === -1 ? '' : entry.slice(0, separator).trim();
    const url = separator === -1 ? '' : entry.slice(separator + 1).trim();
    if (!TARGET_ID.test(id)) throw new Error(`tax mapping target "${entry.trim().slice(0, 40)}" needs id=url`);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`tax mapping target ${id} has an invalid URL`);
    }
    const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
      throw new Error(`tax mapping target ${id} must use https`);
    }
    if (targets.some((target) => target.id === id)) throw new Error(`tax mapping target ${id} is listed twice`);
    targets.push({ id, url: parsed.toString() });
  }
  return targets;
}

/** Remembers which keys reached their target. Swap for a durable store in multi-instance deployments. */
export interface TaxMappingDeliveryLedger {
  isDelivered(key: string): Promise<boolean>;
  markDelivered(key: string): Promise<void>;
}

export class InMemoryTaxMappingDeliveryLedger implements TaxMappingDeliveryLedger {
  private readonly delivered = new Set<string>();
  private readonly maxEntries: number;

  constructor(maxEntries = 50_000) {
    this.maxEntries = maxEntries;
  }

  async isDelivered(key: string): Promise<boolean> {
    return this.delivered.has(key);
  }

  async markDelivered(key: string): Promise<void> {
    if (this.delivered.size >= this.maxEntries) {
      const oldest = this.delivered.values().next().value;
      if (oldest !== undefined) this.delivered.delete(oldest);
    }
    this.delivered.add(key);
  }
}

export interface TaxMappingDelivererOptions {
  send: TaxMappingSender;
  ledger?: TaxMappingDeliveryLedger;
  events?: TaxMappingDeliveryEvents;
  maxAttempts?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

function retryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export class TaxMappingDeliverer {
  private readonly send: TaxMappingSender;
  private readonly ledger: TaxMappingDeliveryLedger;
  private readonly events: TaxMappingDeliveryEvents;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly inFlight = new Map<string, Promise<TaxMappingDeliveryOutcome>>();

  constructor(options: TaxMappingDelivererOptions) {
    this.send = options.send;
    this.ledger = options.ledger ?? new InMemoryTaxMappingDeliveryLedger();
    this.events = options.events ?? createTaxMappingDeliveryEvents(() => {});
    this.maxAttempts = options.maxAttempts ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 250;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1 || this.maxAttempts > 10) {
      throw new Error('maxAttempts must be an integer between 1 and 10');
    }
  }

  /** Deliver one payload to every target. Targets are independent; one failing does not stop the others. */
  async deliver(
    payload: Omit<TaxMappingDeliveryPayload, 'version'>,
    targets: readonly TaxMappingDeliveryTarget[],
  ): Promise<TaxMappingDeliveryOutcome[]> {
    const full: TaxMappingDeliveryPayload = { version: TAX_MAPPING_DELIVERY_VERSION, ...payload };
    return Promise.all(
      targets.map(async (target) => {
        const key = await taxMappingDeliveryKey(full.tenantId, full.planDigest, target.id);
        const running = this.inFlight.get(key);
        if (running) return running;
        const attempt = this.deliverOne(target, key, full).finally(() => this.inFlight.delete(key));
        this.inFlight.set(key, attempt);
        return attempt;
      }),
    );
  }

  private async deliverOne(
    target: TaxMappingDeliveryTarget,
    idempotencyKey: string,
    payload: TaxMappingDeliveryPayload,
  ): Promise<TaxMappingDeliveryOutcome> {
    const base = { targetId: target.id, idempotencyKey, tenantId: payload.tenantId };
    if (await this.ledger.isDelivered(idempotencyKey)) {
      this.events.emit({ name: 'tax_mapping.delivery_skipped', ...base, reason: 'already_delivered' });
      return { targetId: target.id, idempotencyKey, status: 'duplicate', attempts: 0, lastStatus: null };
    }

    let lastStatus: number | null = null;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        lastStatus = (await this.send({ target, idempotencyKey, payload })).status;
      } catch {
        lastStatus = null;
      }
      if (lastStatus !== null && ((lastStatus >= 200 && lastStatus < 300) || lastStatus === 409)) {
        await this.ledger.markDelivered(idempotencyKey);
        const status: TaxMappingDeliveryStatus = lastStatus === 409 ? 'duplicate' : 'delivered';
        this.events.emit({ name: 'tax_mapping.delivery_succeeded', ...base, attempts: attempt, httpStatus: lastStatus });
        return { targetId: target.id, idempotencyKey, status, attempts: attempt, lastStatus };
      }
      if (lastStatus !== null && !retryable(lastStatus)) {
        this.events.emit({ name: 'tax_mapping.delivery_failed', ...base, attempts: attempt, httpStatus: lastStatus, reason: 'permanent' });
        return { targetId: target.id, idempotencyKey, status: 'failed', attempts: attempt, lastStatus, reason: 'permanent' };
      }
      if (attempt < this.maxAttempts) {
        this.events.emit({ name: 'tax_mapping.delivery_retried', ...base, attempt, httpStatus: lastStatus });
        await this.sleep(this.baseDelayMs * 2 ** (attempt - 1));
      }
    }
    this.events.emit({
      name: 'tax_mapping.delivery_failed',
      ...base,
      attempts: this.maxAttempts,
      httpStatus: lastStatus,
      reason: 'retries_exhausted',
    });
    return {
      targetId: target.id,
      idempotencyKey,
      status: 'failed',
      attempts: this.maxAttempts,
      lastStatus,
      reason: 'retries_exhausted',
    };
  }
}

/** `fetch`-based sender with a per-request timeout. */
export function createFetchTaxMappingSender(
  fetcher: typeof fetch = fetch,
  timeoutMs = 5_000,
): TaxMappingSender {
  return async ({ target, idempotencyKey, payload }) => {
    const response = await fetcher(target.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status };
  };
}
