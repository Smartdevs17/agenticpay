/**
 * Edge credential vault entry handler with staged rollout (#1759).
 *
 * Evaluates deterministic staged rollout cohorts (disabled -> canary ->
 * percentage -> ga) with kill-switch and allowlist/denylist precedence, and
 * validates sealed credential envelopes before they cross into backend storage.
 * Zero external dependencies so it runs identically in edge workers and Node.
 */

export type RolloutStage = 'disabled' | 'canary' | 'percentage' | 'ga';

export type RolloutDecisionReason =
  | 'allowed_ga'
  | 'allowed_allowlist'
  | 'allowed_rollout'
  | 'deferred_rollout'
  | 'denied_disabled'
  | 'denied_denylist'
  | 'denied_kill_switch';

export interface StagedRolloutConfig {
  stage: RolloutStage;
  /** Percentage of hashed buckets [0..100] admitted in canary/percentage stages. */
  rolloutPercent: number;
  allowlistOrgs?: readonly string[];
  denylistOrgs?: readonly string[];
  emergencyKillSwitch?: boolean;
  /** Optional hash salt so cohorts can be rotated cleanly between rollouts. */
  salt?: string;
}

export interface StagedRolloutEvaluation {
  allowed: boolean;
  stage: RolloutStage;
  reason: RolloutDecisionReason;
  bucket: number;
  orgId: string;
  entryId: string;
}

export interface CredentialVaultEntryInput {
  entryId: string;
  orgId: string;
  provider: string;
  keyVersion: number;
  /** Base64 or hex-encoded ciphertext produced by envelope encryption. */
  ciphertext: string;
  /** Base64 or hex-encoded IV / nonce (at least 12 bytes). */
  iv: string;
  /** Base64 or hex-encoded authentication tag (16 bytes for AES-GCM). */
  authTag: string;
  expiresAt?: number;
  rotationWindowSeconds?: number;
  traceId?: string;
}

export interface NormalizedCredentialVaultEntry {
  entryId: string;
  orgId: string;
  provider: string;
  keyVersion: number;
  ciphertextLength: number;
  ciphertextFingerprint: string;
  iv: string;
  authTag: string;
  ciphertext: string;
  expiresAt: number | null;
  rotationWindowSeconds: number;
}

export type CredentialVaultErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_ENTRY'
  | 'PLAINTEXT_SECRET_DETECTED'
  | 'EXPIRED_CREDENTIAL'
  | 'INVALID_JSON';

export class CredentialVaultError extends Error {
  readonly code: CredentialVaultErrorCode;

  constructor(code: CredentialVaultErrorCode, message: string) {
    super(message);
    this.name = 'CredentialVaultError';
    this.code = code;
  }
}

export interface CredentialVaultEvent {
  name:
    | 'credential_vault.rollout_evaluated'
    | 'credential_vault.entry_validated'
    | 'credential_vault.entry_rejected';
  orgId?: string;
  entryId?: string;
  provider?: string;
  stage?: RolloutStage;
  reason?: string;
  bucket?: number;
  code?: CredentialVaultErrorCode;
  traceId?: string;
}

export interface CredentialVaultEvents {
  emit(event: CredentialVaultEvent): void;
  snapshot(): Readonly<Record<string, number>>;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_PROVIDER = /^[a-z][a-z0-9_-]{1,63}$/;
const ENCODED_BLOB = /^(?:[0-9a-fA-F]{16,}|[A-Za-z0-9+/=_-]{16,})$/;
const MAX_CIPHERTEXT_CHARS = 32_768;
const DEFAULT_ROTATION_WINDOW_SECONDS = 86_400 * 30; // 30 days
const VALID_STAGES: readonly RolloutStage[] = [
  'disabled',
  'canary',
  'percentage',
  'ga',
];

/**
 * Heuristic patterns for raw secrets that must never enter the vault unsealed.
 * Rejecting them at the edge protects logs, queues, and storage from accidental
 * plaintext credential submissions.
 */
const PLAINTEXT_PATTERNS: readonly RegExp[] = [
  /(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}/,
  /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/,
  /\bS[A-Z2-7]{55}\b/, // Stellar Ed25519 secret seed
  /\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

export function createCredentialVaultEvents(
  write: (line: string) => void = (line) => console.info(line),
): CredentialVaultEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const suffix = event.reason ?? event.code ?? 'ok';
      const key = `${event.name}.${suffix}`;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        const { name, ...fields } = event;
        write(
          JSON.stringify({
            service: 'credential-vault-entry',
            event: name,
            ...fields,
          }),
        );
      } catch {
        // Observability must never interrupt request handling.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

/** Deterministic FNV-1a 32-bit hash for sticky cohort bucketing and fingerprints. */
export function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function computeRolloutBucket(
  orgId: string,
  entryId: string,
  salt = 'v1',
): number {
  const hex = fnv1a32Hex(`${salt}:${orgId}:${entryId}`);
  return Number.parseInt(hex, 16) % 100;
}

export function validateRolloutConfig(config: StagedRolloutConfig): void {
  if (!config || typeof config !== 'object') {
    throw new CredentialVaultError(
      'INVALID_CONFIG',
      'rollout config must be an object',
    );
  }
  if (!VALID_STAGES.includes(config.stage)) {
    throw new CredentialVaultError(
      'INVALID_CONFIG',
      `unsupported rollout stage: ${String(config.stage)}`,
    );
  }
  if (
    typeof config.rolloutPercent !== 'number' ||
    !Number.isFinite(config.rolloutPercent) ||
    config.rolloutPercent < 0 ||
    config.rolloutPercent > 100
  ) {
    throw new CredentialVaultError(
      'INVALID_CONFIG',
      'rolloutPercent must be between 0 and 100',
    );
  }
  if (config.stage === 'canary' && config.rolloutPercent > 25) {
    throw new CredentialVaultError(
      'INVALID_CONFIG',
      'canary stage rolloutPercent cannot exceed 25',
    );
  }
}

export function evaluateStagedRollout(
  params: { orgId: string; entryId: string; traceId?: string },
  config: StagedRolloutConfig,
  events: CredentialVaultEvents = createCredentialVaultEvents(),
): StagedRolloutEvaluation {
  validateRolloutConfig(config);

  if (!SAFE_ID.test(params.orgId)) {
    throw new CredentialVaultError('INVALID_ENTRY', 'orgId is invalid');
  }
  if (!SAFE_ID.test(params.entryId)) {
    throw new CredentialVaultError('INVALID_ENTRY', 'entryId is invalid');
  }

  const bucket = computeRolloutBucket(
    params.orgId,
    params.entryId,
    config.salt ?? 'v1',
  );
  const denylist = new Set(config.denylistOrgs ?? []);
  const allowlist = new Set(config.allowlistOrgs ?? []);

  let allowed = false;
  let reason: RolloutDecisionReason;

  if (config.emergencyKillSwitch) {
    allowed = false;
    reason = 'denied_kill_switch';
  } else if (denylist.has(params.orgId)) {
    allowed = false;
    reason = 'denied_denylist';
  } else if (config.stage === 'disabled') {
    allowed = false;
    reason = 'denied_disabled';
  } else if (allowlist.has(params.orgId)) {
    allowed = true;
    reason = 'allowed_allowlist';
  } else if (config.stage === 'ga') {
    allowed = true;
    reason = 'allowed_ga';
  } else if (bucket < config.rolloutPercent) {
    allowed = true;
    reason = 'allowed_rollout';
  } else {
    allowed = false;
    reason = 'deferred_rollout';
  }

  events.emit({
    name: 'credential_vault.rollout_evaluated',
    orgId: params.orgId,
    entryId: params.entryId,
    stage: config.stage,
    reason,
    bucket,
    traceId: params.traceId,
  });

  return {
    allowed,
    stage: config.stage,
    reason,
    bucket,
    orgId: params.orgId,
    entryId: params.entryId,
  };
}

export function containsPlaintextSecret(value: string): boolean {
  return PLAINTEXT_PATTERNS.some((pattern) => pattern.test(value));
}

export function normalizeCredentialVaultEntry(
  input: CredentialVaultEntryInput,
  options: { nowMs?: number; events?: CredentialVaultEvents } = {},
): NormalizedCredentialVaultEntry {
  const events = options.events ?? createCredentialVaultEvents();
  const nowMs = options.nowMs ?? Date.now();

  const reject = (code: CredentialVaultErrorCode, message: string): never => {
    events.emit({
      name: 'credential_vault.entry_rejected',
      orgId: typeof input?.orgId === 'string' ? input.orgId : undefined,
      entryId: typeof input?.entryId === 'string' ? input.entryId : undefined,
      code,
      traceId: input?.traceId,
    });
    throw new CredentialVaultError(code, message);
  };

  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    reject('INVALID_ENTRY', 'vault entry must be an object');
  }
  if (typeof input.entryId !== 'string' || !SAFE_ID.test(input.entryId)) {
    reject('INVALID_ENTRY', 'entryId is invalid');
  }
  if (typeof input.orgId !== 'string' || !SAFE_ID.test(input.orgId)) {
    reject('INVALID_ENTRY', 'orgId is invalid');
  }
  const provider =
    typeof input.provider === 'string' ? input.provider.trim().toLowerCase() : '';
  if (!SAFE_PROVIDER.test(provider)) {
    reject('INVALID_ENTRY', 'provider must be a lowercase slug');
  }
  if (
    typeof input.keyVersion !== 'number' ||
    !Number.isInteger(input.keyVersion) ||
    input.keyVersion < 1
  ) {
    reject('INVALID_ENTRY', 'keyVersion must be a positive integer');
  }
  if (typeof input.ciphertext !== 'string' || input.ciphertext.length === 0) {
    reject('INVALID_ENTRY', 'ciphertext is required');
  }
  if (input.ciphertext.length > MAX_CIPHERTEXT_CHARS) {
    reject(
      'INVALID_ENTRY',
      `ciphertext exceeds ${MAX_CIPHERTEXT_CHARS} characters`,
    );
  }
  if (containsPlaintextSecret(input.ciphertext)) {
    reject(
      'PLAINTEXT_SECRET_DETECTED',
      'ciphertext matches a raw plaintext secret pattern and was rejected',
    );
  }
  if (!ENCODED_BLOB.test(input.ciphertext)) {
    reject('INVALID_ENTRY', 'ciphertext must be base64 or hex encoded');
  }
  if (typeof input.iv !== 'string' || !ENCODED_BLOB.test(input.iv)) {
    reject('INVALID_ENTRY', 'iv must be base64 or hex encoded');
  }
  if (typeof input.authTag !== 'string' || !ENCODED_BLOB.test(input.authTag)) {
    reject('INVALID_ENTRY', 'authTag must be base64 or hex encoded');
  }

  let expiresAt: number | null = null;
  if (input.expiresAt !== undefined) {
    if (
      typeof input.expiresAt !== 'number' ||
      !Number.isFinite(input.expiresAt) ||
      input.expiresAt <= 0
    ) {
      reject('INVALID_ENTRY', 'expiresAt must be a positive unix ms timestamp');
    }
    if (input.expiresAt <= nowMs) {
      reject('EXPIRED_CREDENTIAL', 'credential expiresAt is already in the past');
    }
    expiresAt = input.expiresAt;
  }

  const rotationWindowSeconds =
    input.rotationWindowSeconds ?? DEFAULT_ROTATION_WINDOW_SECONDS;
  if (
    typeof rotationWindowSeconds !== 'number' ||
    !Number.isInteger(rotationWindowSeconds) ||
    rotationWindowSeconds < 60
  ) {
    reject(
      'INVALID_ENTRY',
      'rotationWindowSeconds must be an integer >= 60',
    );
  }

  const normalized: NormalizedCredentialVaultEntry = {
    entryId: input.entryId,
    orgId: input.orgId,
    provider,
    keyVersion: input.keyVersion,
    ciphertextLength: input.ciphertext.length,
    ciphertextFingerprint: `fnv1a:${fnv1a32Hex(input.ciphertext)}`,
    iv: input.iv,
    authTag: input.authTag,
    ciphertext: input.ciphertext,
    expiresAt,
    rotationWindowSeconds,
  };

  events.emit({
    name: 'credential_vault.entry_validated',
    orgId: normalized.orgId,
    entryId: normalized.entryId,
    provider: normalized.provider,
    reason: 'validated',
    traceId: input.traceId,
  });

  return normalized;
}

export function handleCredentialVaultEntryJson(
  rawBody: string,
  config: StagedRolloutConfig,
  options: { nowMs?: number; events?: CredentialVaultEvents } = {},
): {
  rollout: StagedRolloutEvaluation;
  entry: NormalizedCredentialVaultEntry | null;
} {
  let parsed: CredentialVaultEntryInput;
  try {
    parsed = JSON.parse(rawBody) as CredentialVaultEntryInput;
  } catch {
    throw new CredentialVaultError('INVALID_JSON', 'body must be valid JSON');
  }
  const events = options.events ?? createCredentialVaultEvents();
  const entry = normalizeCredentialVaultEntry(parsed, {
    nowMs: options.nowMs,
    events,
  });
  const rollout = evaluateStagedRollout(
    { orgId: entry.orgId, entryId: entry.entryId, traceId: parsed.traceId },
    config,
    events,
  );
  return {
    rollout,
    entry: rollout.allowed ? entry : null,
  };
}
