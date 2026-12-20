/**
 * PCI vault entry rollout Plan DSL and token-reference contract (#1736).
 *
 * Allows operators to launch PCI vault entry behind the `pci-vault-entry`
 * feature flag using a concise, auditable DSL:
 *
 *   # Comments start with '#'
 *   flag pci-vault-entry
 *   rollout percentage=25
 *   allow tenant=merch_beta_1
 *   deny tenant=merch_suspended
 *   allow_kinds card,bank_account
 *   max_tokens_per_customer 10
 *
 * Rollout defaults to `disabled` (fail-closed). `deny` overrides `allow` and
 * percentage buckets. Consistent FNV-1a hashing guarantees that the same
 * `tenantId` always maps to the same bucket across deploys.
 *
 * Raw card or bank fields (`pan`, `cvv`, `card_number`, `account_number`,
 * `routing_number`, `iban`, `pin`, etc.) are refused at any nesting depth so
 * callers cannot accidentally push raw PCI data into backend persistence.
 */
import { createHash } from 'node:crypto';

export const PCI_VAULT_ENTRY_FLAG = 'pci-vault-entry' as const;
export const MAX_PCI_VAULT_PLAN_BYTES = 16 * 1024;
export const DEFAULT_MAX_TOKENS_PER_CUSTOMER = 25;
export const MAX_TOKENS_PER_CUSTOMER_LIMIT = 500;

export const PCI_VAULT_TOKEN_KINDS = ['card', 'bank_account'] as const;
export type PciVaultTokenKind = (typeof PCI_VAULT_TOKEN_KINDS)[number];

export type PciVaultRolloutMode = 'disabled' | 'enabled' | 'percentage' | 'allowlist';

export interface PciVaultEntryPlan {
  flagName: string;
  mode: PciVaultRolloutMode;
  percentage: number;
  allowTenants: string[];
  denyTenants: string[];
  allowedKinds: PciVaultTokenKind[];
  maxTokensPerCustomer: number;
}

export interface PciVaultFlagEvaluation {
  allowed: boolean;
  flagName: string;
  mode: PciVaultRolloutMode;
  bucket: number;
  reason:
    | 'enabled_all'
    | 'allowlisted'
    | 'percentage_included'
    | 'percentage_excluded'
    | 'not_in_allowlist'
    | 'tenant_denied'
    | 'flag_disabled'
    | 'kind_not_allowed';
  maxTokensPerCustomer: number;
}

export interface PciVaultTokenInput {
  tokenId: string;
  tenantId: string;
  customerId: string;
  kind: PciVaultTokenKind;
  last4: string;
  brand?: string;
  fingerprintSha256?: string;
  expiresAt?: number;
  metadata?: Record<string, unknown>;
}

export interface ValidatedPciVaultToken {
  tokenId: string;
  tenantId: string;
  customerId: string;
  kind: PciVaultTokenKind;
  last4: string;
  brand: string | null;
  fingerprintSha256: string | null;
  expiresAt: number | null;
}

export type PciVaultPlanErrorCode =
  | 'PLAN_TOO_LARGE'
  | 'SYNTAX_ERROR'
  | 'INVALID_FLAG_NAME'
  | 'INVALID_ROLLOUT'
  | 'INVALID_TENANT'
  | 'INVALID_TOKEN_KIND'
  | 'INVALID_QUOTA'
  | 'INVALID_TOKEN_INPUT'
  | 'SENSITIVE_FIELD_REJECTED';

export const PCI_VAULT_PLAN_HTTP_STATUS: Record<PciVaultPlanErrorCode, number> = {
  PLAN_TOO_LARGE: 413,
  SYNTAX_ERROR: 422,
  INVALID_FLAG_NAME: 422,
  INVALID_ROLLOUT: 422,
  INVALID_TENANT: 422,
  INVALID_TOKEN_KIND: 422,
  INVALID_QUOTA: 422,
  INVALID_TOKEN_INPUT: 422,
  SENSITIVE_FIELD_REJECTED: 422,
};

export class PciVaultPlanError extends Error {
  readonly code: PciVaultPlanErrorCode;
  readonly status: number;
  readonly line?: number;

  constructor(code: PciVaultPlanErrorCode, message: string, line?: number) {
    super(message);
    this.name = 'PciVaultPlanError';
    this.code = code;
    this.status = PCI_VAULT_PLAN_HTTP_STATUS[code];
    if (line !== undefined) this.line = line;
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const LAST4 = /^\d{4}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const BRAND = /^[a-z0-9_-]{2,32}$/;
const KIND_SET = new Set<string>(PCI_VAULT_TOKEN_KINDS);
const SENSITIVE_KEYS = new Set([
  'pan',
  'cardnumber',
  'card_number',
  'cvv',
  'cvc',
  'cvv2',
  'securitycode',
  'security_code',
  'accountnumber',
  'account_number',
  'routingnumber',
  'routing_number',
  'iban',
  'track1',
  'track2',
  'pin',
]);

/** Consistent FNV-1a 32-bit bucket in [0, 99]. */
export function hashTenantBucket(identifier: string): number {
  let hash = 2166136261;
  for (let i = 0; i < identifier.length; i += 1) {
    hash ^= identifier.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash % 100;
}

export function findPciSensitiveField(value: unknown, depth = 0): string | null {
  if (depth > 16 || value === null || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findPciSensitiveField(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (SENSITIVE_KEYS.has(normalized)) return key;
    const hit = findPciSensitiveField(nested, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export function parsePciVaultEntryPlan(source: string): PciVaultEntryPlan {
  if (Buffer.byteLength(source, 'utf8') > MAX_PCI_VAULT_PLAN_BYTES) {
    throw new PciVaultPlanError('PLAN_TOO_LARGE', 'PCI vault rollout plan exceeds 16 KiB limit');
  }

  let flagName: string = PCI_VAULT_ENTRY_FLAG;
  let mode: PciVaultRolloutMode = 'disabled';
  let percentage = 0;
  const allowTenants = new Set<string>();
  const denyTenants = new Set<string>();
  let allowedKinds: PciVaultTokenKind[] = [...PCI_VAULT_TOKEN_KINDS];
  let maxTokensPerCustomer = DEFAULT_MAX_TOKENS_PER_CUSTOMER;

  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const raw = lines[i]?.trim() ?? '';
    if (!raw || raw.startsWith('#')) continue;

    const tokens = raw.split(/\s+/);
    const directive = tokens[0];
    const arg = tokens[1];
    if (tokens.length !== 2 || !directive || !arg) {
      throw new PciVaultPlanError('SYNTAX_ERROR', `expected "<directive> <value>"`, lineNo);
    }

    if (directive === 'flag') {
      if (arg !== PCI_VAULT_ENTRY_FLAG) {
        throw new PciVaultPlanError(
          'INVALID_FLAG_NAME',
          `flag must be "${PCI_VAULT_ENTRY_FLAG}", got "${arg}"`,
          lineNo,
        );
      }
      flagName = arg;
    } else if (directive === 'rollout') {
      if (arg === 'disabled' || arg === 'enabled' || arg === 'allowlist') {
        mode = arg;
        percentage = arg === 'enabled' ? 100 : 0;
      } else if (arg.startsWith('percentage=')) {
        const num = Number(arg.slice('percentage='.length));
        if (!Number.isInteger(num) || num < 0 || num > 100) {
          throw new PciVaultPlanError('INVALID_ROLLOUT', 'percentage must be an integer between 0 and 100', lineNo);
        }
        mode = 'percentage';
        percentage = num;
      } else {
        throw new PciVaultPlanError(
          'INVALID_ROLLOUT',
          `unsupported rollout "${arg}"; use disabled, enabled, allowlist, or percentage=<0-100>`,
          lineNo,
        );
      }
    } else if (directive === 'allow' || directive === 'deny') {
      if (!arg.startsWith('tenant=')) {
        throw new PciVaultPlanError('SYNTAX_ERROR', `${directive} expects tenant=<id>`, lineNo);
      }
      const tenant = arg.slice('tenant='.length);
      if (!SAFE_ID.test(tenant)) {
        throw new PciVaultPlanError('INVALID_TENANT', `invalid tenant identifier "${tenant}"`, lineNo);
      }
      if (directive === 'allow') allowTenants.add(tenant);
      else denyTenants.add(tenant);
    } else if (directive === 'allow_kinds') {
      const parsedKinds = arg
        .split(',')
        .map((k) => k.trim())
        .filter(Boolean);
      if (parsedKinds.length === 0 || parsedKinds.some((k) => !KIND_SET.has(k))) {
        throw new PciVaultPlanError(
          'INVALID_TOKEN_KIND',
          `allow_kinds must be a subset of ${PCI_VAULT_TOKEN_KINDS.join(',')}`,
          lineNo,
        );
      }
      allowedKinds = [...new Set(parsedKinds)] as PciVaultTokenKind[];
    } else if (directive === 'max_tokens_per_customer') {
      const quota = Number(arg);
      if (!Number.isInteger(quota) || quota < 1 || quota > MAX_TOKENS_PER_CUSTOMER_LIMIT) {
        throw new PciVaultPlanError(
          'INVALID_QUOTA',
          `max_tokens_per_customer must be an integer in 1..${MAX_TOKENS_PER_CUSTOMER_LIMIT}`,
          lineNo,
        );
      }
      maxTokensPerCustomer = quota;
    } else {
      throw new PciVaultPlanError('SYNTAX_ERROR', `unknown directive "${directive}"`, lineNo);
    }
  }

  return {
    flagName,
    mode,
    percentage,
    allowTenants: [...allowTenants].sort(),
    denyTenants: [...denyTenants].sort(),
    allowedKinds: [...allowedKinds].sort() as PciVaultTokenKind[],
    maxTokensPerCustomer,
  };
}

export function evaluatePciVaultEntryPlan(
  plan: PciVaultEntryPlan,
  context: { tenantId: string; kind?: PciVaultTokenKind },
): PciVaultFlagEvaluation {
  if (!SAFE_ID.test(context.tenantId)) {
    throw new PciVaultPlanError('INVALID_TENANT', 'tenantId must be a valid identifier');
  }
  const bucket = hashTenantBucket(context.tenantId);

  if (plan.denyTenants.includes(context.tenantId)) {
    return {
      allowed: false,
      flagName: plan.flagName,
      mode: plan.mode,
      bucket,
      reason: 'tenant_denied',
      maxTokensPerCustomer: plan.maxTokensPerCustomer,
    };
  }

  if (context.kind !== undefined && !plan.allowedKinds.includes(context.kind)) {
    return {
      allowed: false,
      flagName: plan.flagName,
      mode: plan.mode,
      bucket,
      reason: 'kind_not_allowed',
      maxTokensPerCustomer: plan.maxTokensPerCustomer,
    };
  }

  if (plan.mode === 'disabled') {
    return {
      allowed: false,
      flagName: plan.flagName,
      mode: plan.mode,
      bucket,
      reason: 'flag_disabled',
      maxTokensPerCustomer: plan.maxTokensPerCustomer,
    };
  }

  if (plan.allowTenants.includes(context.tenantId)) {
    return {
      allowed: true,
      flagName: plan.flagName,
      mode: plan.mode,
      bucket,
      reason: 'allowlisted',
      maxTokensPerCustomer: plan.maxTokensPerCustomer,
    };
  }

  if (plan.mode === 'enabled') {
    return {
      allowed: true,
      flagName: plan.flagName,
      mode: plan.mode,
      bucket,
      reason: 'enabled_all',
      maxTokensPerCustomer: plan.maxTokensPerCustomer,
    };
  }

  if (plan.mode === 'allowlist') {
    return {
      allowed: false,
      flagName: plan.flagName,
      mode: plan.mode,
      bucket,
      reason: 'not_in_allowlist',
      maxTokensPerCustomer: plan.maxTokensPerCustomer,
    };
  }

  const included = bucket < plan.percentage;
  return {
    allowed: included,
    flagName: plan.flagName,
    mode: plan.mode,
    bucket,
    reason: included ? 'percentage_included' : 'percentage_excluded',
    maxTokensPerCustomer: plan.maxTokensPerCustomer,
  };
}

export function validatePciVaultTokenInput(input: PciVaultTokenInput): ValidatedPciVaultToken {
  const sensitive = findPciSensitiveField(input);
  if (sensitive) {
    throw new PciVaultPlanError(
      'SENSITIVE_FIELD_REJECTED',
      `raw sensitive field "${sensitive}" is not permitted in vault token persistence`,
    );
  }
  if (!SAFE_ID.test(input.tokenId)) {
    throw new PciVaultPlanError('INVALID_TOKEN_INPUT', 'tokenId must be a valid identifier');
  }
  if (!SAFE_ID.test(input.tenantId)) {
    throw new PciVaultPlanError('INVALID_TOKEN_INPUT', 'tenantId must be a valid identifier');
  }
  if (!SAFE_ID.test(input.customerId)) {
    throw new PciVaultPlanError('INVALID_TOKEN_INPUT', 'customerId must be a valid identifier');
  }
  if (!KIND_SET.has(input.kind)) {
    throw new PciVaultPlanError('INVALID_TOKEN_KIND', `unsupported token kind "${String(input.kind)}"`);
  }
  if (!LAST4.test(input.last4)) {
    throw new PciVaultPlanError('INVALID_TOKEN_INPUT', 'last4 must be exactly 4 digits');
  }

  let brand: string | null = null;
  if (input.brand !== undefined) {
    const normalized = input.brand.trim().toLowerCase();
    if (!BRAND.test(normalized)) {
      throw new PciVaultPlanError('INVALID_TOKEN_INPUT', 'brand must be 2-32 lowercase alphanumeric chars');
    }
    brand = normalized;
  }

  let fingerprintSha256: string | null = null;
  if (input.fingerprintSha256 !== undefined) {
    const normalized = input.fingerprintSha256.trim().toLowerCase();
    if (!HEX64.test(normalized)) {
      throw new PciVaultPlanError('INVALID_TOKEN_INPUT', 'fingerprintSha256 must be a 64-char lowercase hex digest');
    }
    fingerprintSha256 = normalized;
  }

  let expiresAt: number | null = null;
  if (input.expiresAt !== undefined) {
    if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= 0) {
      throw new PciVaultPlanError('INVALID_TOKEN_INPUT', 'expiresAt must be a positive unix timestamp');
    }
    expiresAt = input.expiresAt;
  }

  return {
    tokenId: input.tokenId,
    tenantId: input.tenantId,
    customerId: input.customerId,
    kind: input.kind,
    last4: input.last4,
    brand,
    fingerprintSha256,
    expiresAt,
  };
}

export function pciVaultPlanDigest(plan: PciVaultEntryPlan): string {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}
