/**
 * Credential vault entry, rolled out behind a feature flag (#1749).
 *
 *   GET  /api/v1/credential-vault/availability   is entry enabled for me?
 *   POST /api/v1/credential-vault/entries        store a provider credential
 *
 * Both routes need an authenticated principal (`authMiddleware`, passed in
 * where the router is mounted). Entry also
 * needs:
 *
 * 1. The `credential-vault-entry` flag enabled for the caller. The flag is
 *    evaluated with the authenticated principal id, never a client-supplied
 *    header, so a caller cannot pick a rollout bucket or an allowlist entry.
 *    The flag is off by default; turn it on with
 *    `FEATURE_CREDENTIAL_VAULT_ENTRY=true|<N>%` or a runtime allowlist override.
 * 2. An `admin` or `owner` role.
 * 3. An `Idempotency-Key` header. A retry with the same key and body replays
 *    the original receipt without writing the vault again; the same key with
 *    a different body is refused.
 *
 * The body is validated with the shared contract in
 * `packages/payment-types/credential_vault_entry` and written to the existing
 * encrypted `ProviderCredentialVault`, which seals the value and records the
 * write in the audit trail. Responses, errors and `credential_vault_entry.*`
 * events never contain the value.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import {
  CREDENTIAL_VAULT_ENTRY_FLAG,
  CredentialVaultEntryError,
  DEFAULT_CREDENTIAL_TTL_DAYS,
  IDEMPOTENCY_KEY_HEADER,
  describeCredentialVaultEntry,
  parseCredentialVaultEntryRequest,
  parseIdempotencyKey,
  type CredentialVaultEntryAvailability,
  type CredentialVaultEntryErrorCode,
  type CredentialVaultEntryReceipt,
  type CredentialVaultEntryRequest,
} from '../../../packages/payment-types/credential_vault_entry/index.js';
import { featureFlags, type FeatureFlagName } from '../config/featureFlags.js';
import { providerCredentialVault, type ProviderCredentialVault } from '../services/provider-credentials.js';
import { logger } from '../utils/logger.js';

export type CredentialVaultEntryEventName =
  | 'credential_vault_entry.availability'
  | 'credential_vault_entry.flag_denied'
  | 'credential_vault_entry.forbidden'
  | 'credential_vault_entry.unauthenticated'
  | 'credential_vault_entry.stored'
  | 'credential_vault_entry.replayed'
  | 'credential_vault_entry.rejected'
  | 'credential_vault_entry.failed';

export interface CredentialVaultEntryEvents {
  emit(event: { name: CredentialVaultEntryEventName; [key: string]: unknown }): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createCredentialVaultEntryEvents(
  write: (line: string) => void = (line) => logger.info(line),
): CredentialVaultEntryEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const key = event.reason ? `${event.name}.${String(event.reason)}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(JSON.stringify({ service: 'credential-vault-entry', event: name, ...fields }));
      } catch {
        // Observability must never break credential entry.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

export interface FlagEvaluator {
  evaluate(name: FeatureFlagName, identifier?: string): boolean;
}

type VaultWriter = Pick<ProviderCredentialVault, 'put'>;

export interface CredentialVaultEntryOptions {
  vault?: VaultWriter;
  flags?: FlagEvaluator;
  events?: CredentialVaultEntryEvents;
  /**
   * Sets `req.user` for verified callers. Production passes `authMiddleware`
   * (see `backend/src/index.ts`); tests pass a stub.
   */
  authenticate: RequestHandler;
  now?: () => number;
  /** How long a receipt is replayable under its idempotency key. */
  idempotencyTtlMs?: number;
  maxIdempotencyRecords?: number;
}

const ENTRY_ROLES = new Set(['admin', 'owner']);
const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_IDEMPOTENCY_TTL_MS = DAY_MS;

function sendError(res: Response, code: CredentialVaultEntryErrorCode, message: string, field?: string): void {
  const status = new CredentialVaultEntryError(code, message).status;
  res.status(status).json({ error: { code, message, status, ...(field ? { field } : {}) } });
}

function requestId(req: Request): string | undefined {
  const header = req.headers['x-request-id'];
  return req.requestId ?? (typeof header === 'string' ? header : undefined);
}

/**
 * Gate on the `credential-vault-entry` flag for the authenticated principal.
 * Runs after authentication; a request without a principal is refused.
 */
export function credentialVaultEntryFlagGate(
  options: { flags?: FlagEvaluator; events?: CredentialVaultEntryEvents } = {},
): RequestHandler {
  const flags = options.flags ?? featureFlags;
  const events = options.events ?? createCredentialVaultEntryEvents();
  return (req: Request, res: Response, next: NextFunction) => {
    const principal = req.user;
    if (!principal?.id) {
      events.emit({ name: 'credential_vault_entry.unauthenticated', requestId: requestId(req) });
      sendError(res, 'AUTH_REQUIRED', 'Authentication required');
      return;
    }
    if (!flags.evaluate(CREDENTIAL_VAULT_ENTRY_FLAG, principal.id)) {
      events.emit({ name: 'credential_vault_entry.flag_denied', principalId: principal.id, requestId: requestId(req) });
      sendError(res, 'FEATURE_DISABLED', `Feature '${CREDENTIAL_VAULT_ENTRY_FLAG}' is not available`);
      return;
    }
    next();
  };
}

interface IdempotencyRecord {
  fingerprint: string;
  expiresAt: number;
  receipt: CredentialVaultEntryReceipt;
}

export interface CredentialVaultEntryRouter {
  router: Router;
  events: CredentialVaultEntryEvents;
}

export function createCredentialVaultEntryRouter(options: CredentialVaultEntryOptions): CredentialVaultEntryRouter {
  const vault = options.vault ?? providerCredentialVault;
  const flags = options.flags ?? featureFlags;
  const events = options.events ?? createCredentialVaultEntryEvents();
  const authenticate = options.authenticate;
  const now = options.now ?? Date.now;
  const idempotencyTtlMs = options.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
  const maxRecords = options.maxIdempotencyRecords ?? 10_000;
  const records = new Map<string, IdempotencyRecord>();
  // Request fingerprints are keyed HMACs, so the in-memory map never holds a plain hash of a secret.
  const fingerprintKey = randomBytes(32);

  const fingerprint = (request: CredentialVaultEntryRequest) =>
    createHmac('sha256', fingerprintKey)
      .update(JSON.stringify([request.provider, request.name, request.kind, request.ttlDays ?? null, request.value]))
      .digest('hex');

  // Records are kept in insertion order, so the oldest are dropped first.
  const prune = (at: number) => {
    for (const [key, record] of records) {
      if (record.expiresAt <= at) records.delete(key);
    }
    while (records.size >= maxRecords) {
      const oldest = records.keys().next().value;
      if (oldest === undefined) break;
      records.delete(oldest);
    }
  };

  const router = Router();
  // Credential entry responses contain operational metadata for a secret-bearing
  // request. Do not allow browsers, proxies or shared caches to retain them.
  router.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    next();
  });
  router.use(authenticate);

  router.get('/availability', (req: Request, res: Response) => {
    if (!req.user?.id) {
      sendError(res, 'AUTH_REQUIRED', 'Authentication required');
      return;
    }
    const enabled = flags.evaluate(CREDENTIAL_VAULT_ENTRY_FLAG, req.user.id);
    events.emit({ name: 'credential_vault_entry.availability', principalId: req.user.id, enabled });
    const body: CredentialVaultEntryAvailability = { enabled, flag: CREDENTIAL_VAULT_ENTRY_FLAG };
    res.json({ data: body });
  });

  router.post('/entries', credentialVaultEntryFlagGate({ flags, events }), (req: Request, res: Response) => {
    const principal = req.user!;
    const correlation = requestId(req);
    if (!ENTRY_ROLES.has(principal.role)) {
      events.emit({ name: 'credential_vault_entry.forbidden', principalId: principal.id, role: principal.role, requestId: correlation });
      sendError(res, 'FORBIDDEN', 'Only admins and owners can enter vault credentials');
      return;
    }

    let idempotencyKey: string;
    let request: CredentialVaultEntryRequest;
    try {
      idempotencyKey = parseIdempotencyKey(req.headers[IDEMPOTENCY_KEY_HEADER]);
      request = parseCredentialVaultEntryRequest(req.body);
    } catch (err) {
      if (err instanceof CredentialVaultEntryError) {
        events.emit({ name: 'credential_vault_entry.rejected', reason: err.code, principalId: principal.id, requestId: correlation });
        sendError(res, err.code, err.message, err.field);
        return;
      }
      throw err;
    }

    const at = now();
    prune(at);
    const scopedKey = `${principal.id}:${idempotencyKey}`;
    const requestFingerprint = fingerprint(request);
    const existing = records.get(scopedKey);
    if (existing && existing.expiresAt > at) {
      if (existing.fingerprint !== requestFingerprint) {
        events.emit({ name: 'credential_vault_entry.rejected', reason: 'IDEMPOTENCY_KEY_REUSED', principalId: principal.id, requestId: correlation });
        sendError(res, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used for a different entry');
        return;
      }
      events.emit({ name: 'credential_vault_entry.replayed', entry: describeCredentialVaultEntry(request), principalId: principal.id, requestId: correlation });
      res.status(200).json({ data: { ...existing.receipt, replayed: true } });
      return;
    }

    try {
      const ttlDays = request.ttlDays ?? DEFAULT_CREDENTIAL_TTL_DAYS;
      const metadata = vault.put({
        provider: request.provider,
        name: request.name,
        value: request.value,
        ttlMs: ttlDays * DAY_MS,
        actorId: principal.id,
      });
      const receipt: CredentialVaultEntryReceipt = {
        id: metadata.id,
        provider: metadata.provider,
        name: metadata.name,
        kind: request.kind,
        version: metadata.version,
        storedAt: metadata.updatedAt.toISOString(),
        expiresAt: (metadata.expiresAt ?? new Date(metadata.updatedAt.getTime() + ttlDays * DAY_MS)).toISOString(),
        enteredBy: principal.id,
        replayed: false,
      };
      records.set(scopedKey, { fingerprint: requestFingerprint, expiresAt: at + idempotencyTtlMs, receipt });
      events.emit({
        name: 'credential_vault_entry.stored',
        entry: describeCredentialVaultEntry(request),
        version: receipt.version,
        principalId: principal.id,
        requestId: correlation,
      });
      res.status(201).json({ data: receipt });
    } catch {
      // Nothing is recorded, so the client can retry with the same key once the vault is healthy again.
      events.emit({ name: 'credential_vault_entry.failed', reason: 'vault_error', entry: describeCredentialVaultEntry(request), requestId: correlation });
      sendError(res, 'VAULT_UNAVAILABLE', 'The credential could not be stored; retry with the same Idempotency-Key');
    }
  });

  return { router, events };
}
