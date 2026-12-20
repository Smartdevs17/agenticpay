/**
 * Backend middleware and versioned store for credential vault entries with
 * staged rollout (#1759).
 *
 * Enforces deterministic cohort admission, kill-switch short-circuiting,
 * guarded rollout stage progression (disabled -> canary -> percentage -> ga),
 * plaintext-secret rejection on write payloads, and zero-plaintext metadata
 * reads. Uses only Node built-ins (`node:crypto`).
 */
import { createHash } from 'node:crypto';
import {
  CredentialVaultError,
  createCredentialVaultEvents,
  evaluateStagedRollout,
  normalizeCredentialVaultEntry,
  validateRolloutConfig,
  type CredentialVaultEntryInput,
  type CredentialVaultEvents,
  type NormalizedCredentialVaultEntry,
  type RolloutStage,
  type StagedRolloutConfig,
  type StagedRolloutEvaluation,
} from '../../../workers/src/handlers/credential_vault_entry/index.js';

export type VaultEntryStatus = 'active' | 'rotated' | 'revoked';

export interface StoredVaultEntryMetadata {
  entryId: string;
  orgId: string;
  provider: string;
  keyVersion: number;
  status: VaultEntryStatus;
  sha256Fingerprint: string;
  ciphertextLength: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  rotationWindowSeconds: number;
}

interface StoredVaultEntryInternal extends StoredVaultEntryMetadata {
  ciphertext: string;
  iv: string;
  authTag: string;
}

export interface VaultPutResult {
  metadata: StoredVaultEntryMetadata;
  duplicate: boolean;
}

const STAGE_ORDER: Record<RolloutStage, number> = {
  disabled: 0,
  canary: 1,
  percentage: 2,
  ga: 3,
};

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function toPublicMetadata(
  entry: StoredVaultEntryInternal,
): StoredVaultEntryMetadata {
  return {
    entryId: entry.entryId,
    orgId: entry.orgId,
    provider: entry.provider,
    keyVersion: entry.keyVersion,
    status: entry.status,
    sha256Fingerprint: entry.sha256Fingerprint,
    ciphertextLength: entry.ciphertextLength,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    expiresAt: entry.expiresAt,
    rotationWindowSeconds: entry.rotationWindowSeconds,
  };
}

export interface CredentialVaultStoreOptions {
  initialRollout: StagedRolloutConfig;
  now?: () => number;
  log?: (line: string) => void;
}

export class CredentialVaultEntryStore {
  private rollout: StagedRolloutConfig;
  private readonly now: () => number;
  private readonly events: CredentialVaultEvents;
  private readonly log: (line: string) => void;
  private readonly entries = new Map<string, StoredVaultEntryInternal>();
  private readonly idempotencyKeys = new Map<string, StoredVaultEntryMetadata>();
  private readonly counters = new Map<string, number>();

  constructor(options: CredentialVaultStoreOptions) {
    validateRolloutConfig(options.initialRollout);
    this.rollout = { ...options.initialRollout };
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((line) => console.info(line));
    this.events = createCredentialVaultEvents(this.log);
  }

  private bump(metric: string): void {
    this.counters.set(metric, (this.counters.get(metric) ?? 0) + 1);
  }

  private emitStructured(event: string, fields: Record<string, unknown>): void {
    try {
      this.log(
        JSON.stringify({
          service: 'credential-vault-middleware',
          event,
          timestamp: this.now(),
          ...fields,
        }),
      );
    } catch {
      // Observability must never fail vault operations.
    }
  }

  private compositeKey(orgId: string, entryId: string): string {
    return `${orgId}:${entryId}`;
  }

  getRolloutConfig(): Readonly<StagedRolloutConfig> {
    return {
      ...this.rollout,
      allowlistOrgs: this.rollout.allowlistOrgs
        ? [...this.rollout.allowlistOrgs]
        : undefined,
      denylistOrgs: this.rollout.denylistOrgs
        ? [...this.rollout.denylistOrgs]
        : undefined,
    };
  }

  /**
   * Advances the rollout stage monotonically (`disabled -> canary -> percentage -> ga`),
   * or performs an immediate rollback to `disabled` / kill-switch activation.
   */
  transitionRollout(
    next: StagedRolloutConfig,
    actorId: string,
  ): Readonly<StagedRolloutConfig> {
    validateRolloutConfig(next);
    if (!actorId || actorId.trim().length === 0) {
      throw new CredentialVaultError(
        'INVALID_CONFIG',
        'actorId is required to change rollout stage',
      );
    }

    const fromStage = this.rollout.stage;
    const toStage = next.stage;
    const isEmergencyRollback =
      toStage === 'disabled' || next.emergencyKillSwitch === true;
    const isForwardStep =
      STAGE_ORDER[toStage] === STAGE_ORDER[fromStage] ||
      STAGE_ORDER[toStage] === STAGE_ORDER[fromStage] + 1;

    if (!isEmergencyRollback && !isForwardStep) {
      throw new CredentialVaultError(
        'INVALID_CONFIG',
        `illegal rollout transition from ${fromStage} to ${toStage}; advance one stage at a time or roll back to disabled`,
      );
    }

    this.rollout = { ...next };
    this.bump(`stage_transition.${fromStage}_to_${toStage}`);
    this.emitStructured('credential_vault.stage_changed', {
      fromStage,
      toStage,
      rolloutPercent: next.rolloutPercent,
      emergencyKillSwitch: Boolean(next.emergencyKillSwitch),
      actorId,
    });
    return this.getRolloutConfig();
  }

  evaluateAccess(params: {
    orgId: string;
    entryId: string;
    traceId?: string;
  }): StagedRolloutEvaluation {
    return evaluateStagedRollout(params, this.rollout, this.events);
  }

  put(
    input: CredentialVaultEntryInput,
    options: { idempotencyKey?: string } = {},
  ): VaultPutResult {
    const normalized = normalizeCredentialVaultEntry(input, {
      nowMs: this.now(),
      events: this.events,
    });

    if (options.idempotencyKey) {
      const replayKey = `${normalized.orgId}:${options.idempotencyKey}`;
      const existingReplay = this.idempotencyKeys.get(replayKey);
      if (existingReplay) {
        this.bump('put.duplicate');
        return { metadata: { ...existingReplay }, duplicate: true };
      }
    }

    const key = this.compositeKey(normalized.orgId, normalized.entryId);
    const existing = this.entries.get(key);
    if (existing && normalized.keyVersion <= existing.keyVersion) {
      throw new CredentialVaultError(
        'INVALID_ENTRY',
        `keyVersion ${normalized.keyVersion} must exceed existing version ${existing.keyVersion}`,
      );
    }

    const nowMs = this.now();
    const record: StoredVaultEntryInternal = {
      entryId: normalized.entryId,
      orgId: normalized.orgId,
      provider: normalized.provider,
      keyVersion: normalized.keyVersion,
      status: 'active',
      sha256Fingerprint: sha256(normalized.ciphertext),
      ciphertextLength: normalized.ciphertextLength,
      createdAt: existing ? existing.createdAt : nowMs,
      updatedAt: nowMs,
      expiresAt: normalized.expiresAt,
      rotationWindowSeconds: normalized.rotationWindowSeconds,
      ciphertext: normalized.ciphertext,
      iv: normalized.iv,
      authTag: normalized.authTag,
    };

    this.entries.set(key, record);
    const meta = toPublicMetadata(record);
    if (options.idempotencyKey) {
      this.idempotencyKeys.set(
        `${normalized.orgId}:${options.idempotencyKey}`,
        meta,
      );
    }
    this.bump(existing ? 'put.rotated' : 'put.created');
    this.emitStructured('credential_vault.entry_stored', {
      orgId: meta.orgId,
      entryId: meta.entryId,
      provider: meta.provider,
      keyVersion: meta.keyVersion,
      sha256Fingerprint: meta.sha256Fingerprint,
    });
    return { metadata: meta, duplicate: false };
  }

  getMetadata(orgId: string, entryId: string): StoredVaultEntryMetadata | null {
    const entry = this.entries.get(this.compositeKey(orgId, entryId));
    return entry ? toPublicMetadata(entry) : null;
  }

  /**
   * Returns the sealed envelope only to an explicitly authorized caller with
   * the `vault:reveal` scope when the entry is active and non-expired.
   */
  revealForAuthorizedService(
    orgId: string,
    entryId: string,
    caller: { serviceId: string; scopes: readonly string[] },
  ): Pick<
    NormalizedCredentialVaultEntry,
    'ciphertext' | 'iv' | 'authTag' | 'keyVersion'
  > | null {
    if (!caller.scopes.includes('vault:reveal')) {
      this.bump('reveal.forbidden');
      throw new CredentialVaultError(
        'INVALID_ENTRY',
        'caller lacks required vault:reveal scope',
      );
    }
    const entry = this.entries.get(this.compositeKey(orgId, entryId));
    if (!entry || entry.status === 'revoked') return null;
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
      this.bump('reveal.expired');
      throw new CredentialVaultError(
        'EXPIRED_CREDENTIAL',
        'credential vault entry has expired',
      );
    }
    this.bump('reveal.allowed');
    this.emitStructured('credential_vault.entry_revealed', {
      orgId,
      entryId,
      keyVersion: entry.keyVersion,
      serviceId: caller.serviceId,
    });
    return {
      ciphertext: entry.ciphertext,
      iv: entry.iv,
      authTag: entry.authTag,
      keyVersion: entry.keyVersion,
    };
  }

  revoke(orgId: string, entryId: string, actorId: string): boolean {
    const entry = this.entries.get(this.compositeKey(orgId, entryId));
    if (!entry) return false;
    entry.status = 'revoked';
    entry.updatedAt = this.now();
    this.bump('entry.revoked');
    this.emitStructured('credential_vault.entry_revoked', {
      orgId,
      entryId,
      actorId,
    });
    return true;
  }

  metricsSnapshot(): Readonly<Record<string, number>> {
    return {
      ...this.events.snapshot(),
      ...Object.fromEntries(this.counters),
    };
  }
}

/** Minimal Express-compatible request/response surface (zero external deps). */
export interface VaultMiddlewareRequest {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  params?: Record<string, string | undefined>;
  body?: unknown;
  credentialVaultRollout?: StagedRolloutEvaluation;
  validatedVaultEntry?: NormalizedCredentialVaultEntry;
}

export interface VaultMiddlewareResponse {
  setHeader(name: string, value: string): void;
  status(code: number): VaultMiddlewareResponse;
  json(payload: unknown): void;
}

export type VaultNextFunction = (err?: unknown) => void;

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === 'string' && raw.trim().length > 0
    ? raw.trim()
    : undefined;
}

export function createCredentialVaultEntryMiddleware(
  store: CredentialVaultEntryStore,
  options: { now?: () => number; log?: (line: string) => void } = {},
) {
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? ((line) => console.info(line));

  return function credentialVaultEntryMiddleware(
    req: VaultMiddlewareRequest,
    res: VaultMiddlewareResponse,
    next: VaultNextFunction,
  ): void {
    const bodyObj =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : undefined;

    const orgId =
      headerValue(req.headers, 'x-org-id') ??
      (typeof bodyObj?.orgId === 'string' ? bodyObj.orgId : undefined);
    const entryId =
      req.params?.entryId ??
      headerValue(req.headers, 'x-vault-entry-id') ??
      (typeof bodyObj?.entryId === 'string' ? bodyObj.entryId : undefined);
    const traceId = headerValue(req.headers, 'x-trace-id');

    if (!orgId || !entryId) {
      res.status(400).json({
        error: {
          code: 'MISSING_VAULT_CONTEXT',
          message: 'orgId and entryId are required for credential vault access',
        },
      });
      return;
    }

    let evaluation: StagedRolloutEvaluation;
    try {
      evaluation = store.evaluateAccess({ orgId, entryId, traceId });
    } catch (err) {
      const code =
        err instanceof CredentialVaultError ? err.code : 'INVALID_ENTRY';
      res.status(400).json({
        error: {
          code,
          message: err instanceof Error ? err.message : 'invalid vault context',
        },
      });
      return;
    }

    res.setHeader('X-Vault-Rollout-Stage', evaluation.stage);
    res.setHeader('X-Vault-Rollout-Decision', evaluation.reason);
    res.setHeader('X-Vault-Rollout-Bucket', String(evaluation.bucket));
    req.credentialVaultRollout = evaluation;

    if (!evaluation.allowed) {
      const isUnavailable =
        evaluation.reason === 'denied_disabled' ||
        evaluation.reason === 'denied_kill_switch';
      const status = isUnavailable ? 503 : 403;
      const errorCode =
        evaluation.reason === 'denied_kill_switch'
          ? 'VAULT_KILL_SWITCH_ACTIVE'
          : evaluation.reason === 'denied_disabled'
            ? 'VAULT_ROLLOUT_DISABLED'
            : evaluation.reason === 'denied_denylist'
              ? 'VAULT_ORG_DENIED'
              : 'VAULT_NOT_IN_ROLLOUT_COHORT';
      try {
        log(
          JSON.stringify({
            service: 'credential-vault-middleware',
            event: 'credential_vault.middleware_blocked',
            orgId,
            entryId,
            stage: evaluation.stage,
            reason: evaluation.reason,
            status,
            traceId,
          }),
        );
      } catch {
        // Never break HTTP handling on log failure.
      }
      res.status(status).json({
        error: {
          code: errorCode,
          message: `Credential vault entry blocked (${evaluation.reason})`,
          stage: evaluation.stage,
        },
      });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    if ((method === 'POST' || method === 'PUT') && req.body !== undefined) {
      try {
        const input: CredentialVaultEntryInput = {
          ...(bodyObj as unknown as CredentialVaultEntryInput),
          orgId,
          entryId,
          traceId,
        };
        req.validatedVaultEntry = normalizeCredentialVaultEntry(input, {
          nowMs: now(),
        });
      } catch (err) {
        const code =
          err instanceof CredentialVaultError ? err.code : 'INVALID_ENTRY';
        res.status(422).json({
          error: {
            code,
            message:
              err instanceof Error
                ? err.message
                : 'invalid credential vault entry',
          },
        });
        return;
      }
    }

    next();
  };
}
