/**
 * Feature-flag-gated Prisma persistence boundary for PCI vault entries (#1736).
 *
 * Persists strictly non-sensitive token references (`tokenId`, `kind`, `brand`,
 * `last4`, `fingerprintSha256`) behind the `pci-vault-entry` feature flag and
 * optional Plan DSL rollout policy (`packages/plan-dsl/PCI_vault_entry`).
 *
 * - Off by default (fail-closed): when either the runtime feature flag or the
 *   DSL rollout plan disables a tenant or token kind, writes fail with
 *   `403 FEATURE_DISABLED` before touching Prisma.
 * - Enforces per-customer active token quotas, idempotent retries, conflict
 *   detection, soft revocation, and structured `pci_vault_entry_flag.*` events.
 */
import { createHash } from 'node:crypto';
import {
  PCI_VAULT_ENTRY_FLAG,
  PciVaultPlanError,
  evaluatePciVaultEntryPlan,
  validatePciVaultTokenInput,
  type PciVaultEntryPlan,
  type PciVaultTokenInput,
  type PciVaultTokenKind,
} from '../../packages/plan-dsl/PCI_vault_entry/index.js';
import { featureFlags, type FeatureFlagName } from '../src/config/featureFlags.js';

export type PciVaultRecordStatus = 'active' | 'revoked';

export interface PciVaultEntryRecord {
  tokenId: string;
  tenantId: string;
  customerId: string;
  kind: PciVaultTokenKind;
  last4: string;
  brand: string | null;
  fingerprintSha256: string | null;
  status: PciVaultRecordStatus;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  revokeReason: string | null;
}

export interface PciVaultPrismaDelegate {
  findUnique(args: { where: { tokenId: string } }): Promise<PciVaultEntryRecord | null>;
  findMany(args: {
    where: { tenantId: string; customerId?: string; status?: PciVaultRecordStatus };
  }): Promise<PciVaultEntryRecord[]>;
  count(args: {
    where: { tenantId: string; customerId: string; status: PciVaultRecordStatus };
  }): Promise<number>;
  create(args: { data: PciVaultEntryRecord }): Promise<PciVaultEntryRecord>;
  update(args: {
    where: { tokenId: string };
    data: Partial<PciVaultEntryRecord>;
  }): Promise<PciVaultEntryRecord>;
}

export interface PciVaultFlagEvaluator {
  evaluate(name: FeatureFlagName, identifier?: string): boolean;
}

export type PciVaultStoreErrorCode =
  | 'FEATURE_DISABLED'
  | 'TOKEN_EXISTS'
  | 'TOKEN_NOT_FOUND'
  | 'IDEMPOTENCY_CONFLICT'
  | 'QUOTA_EXCEEDED'
  | 'INVALID_INPUT'
  | 'SENSITIVE_FIELD_REJECTED';

export const PCI_VAULT_STORE_HTTP_STATUS: Record<PciVaultStoreErrorCode, number> = {
  FEATURE_DISABLED: 403,
  TOKEN_EXISTS: 409,
  TOKEN_NOT_FOUND: 404,
  IDEMPOTENCY_CONFLICT: 409,
  QUOTA_EXCEEDED: 422,
  INVALID_INPUT: 422,
  SENSITIVE_FIELD_REJECTED: 422,
};

export class PciVaultStoreError extends Error {
  readonly code: PciVaultStoreErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown>;

  constructor(
    code: PciVaultStoreErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'PciVaultStoreError';
    this.code = code;
    this.status = PCI_VAULT_STORE_HTTP_STATUS[code];
    this.details = details;
  }
}

export interface PciVaultEntryEvents {
  emit(event: string, fields: Record<string, unknown>): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createPciVaultEntryEvents(
  write: (line: string) => void = (line) => console.info(line),
): PciVaultEntryEvents {
  const counters = new Map<string, number>();
  return {
    emit(event, fields) {
      counters.set(event, (counters.get(event) ?? 0) + 1);
      try {
        write(JSON.stringify({ service: 'pci-vault-entry-prisma', event, ...fields }));
      } catch {
        // Observability writes must never disrupt persistence.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

function cloneRecord(rec: PciVaultEntryRecord): PciVaultEntryRecord {
  return {
    ...rec,
    createdAt: new Date(rec.createdAt.getTime()),
    updatedAt: new Date(rec.updatedAt.getTime()),
    expiresAt: rec.expiresAt ? new Date(rec.expiresAt.getTime()) : null,
    revokedAt: rec.revokedAt ? new Date(rec.revokedAt.getTime()) : null,
  };
}

/** In-memory Prisma-compatible delegate for deterministic unit/integration tests. */
export class InMemoryPciVaultPrismaDelegate implements PciVaultPrismaDelegate {
  private readonly rows = new Map<string, PciVaultEntryRecord>();

  async findUnique(args: { where: { tokenId: string } }): Promise<PciVaultEntryRecord | null> {
    const row = this.rows.get(args.where.tokenId);
    return row ? cloneRecord(row) : null;
  }

  async findMany(args: {
    where: { tenantId: string; customerId?: string; status?: PciVaultRecordStatus };
  }): Promise<PciVaultEntryRecord[]> {
    const out: PciVaultEntryRecord[] = [];
    for (const row of this.rows.values()) {
      if (row.tenantId !== args.where.tenantId) continue;
      if (args.where.customerId !== undefined && row.customerId !== args.where.customerId) continue;
      if (args.where.status !== undefined && row.status !== args.where.status) continue;
      out.push(cloneRecord(row));
    }
    return out;
  }

  async count(args: {
    where: { tenantId: string; customerId: string; status: PciVaultRecordStatus };
  }): Promise<number> {
    let total = 0;
    for (const row of this.rows.values()) {
      if (
        row.tenantId === args.where.tenantId &&
        row.customerId === args.where.customerId &&
        row.status === args.where.status
      ) {
        total += 1;
      }
    }
    return total;
  }

  async create(args: { data: PciVaultEntryRecord }): Promise<PciVaultEntryRecord> {
    if (this.rows.has(args.data.tokenId)) {
      throw new PciVaultStoreError('TOKEN_EXISTS', `token ${args.data.tokenId} already exists`);
    }
    const stored = cloneRecord(args.data);
    this.rows.set(stored.tokenId, stored);
    return cloneRecord(stored);
  }

  async update(args: {
    where: { tokenId: string };
    data: Partial<PciVaultEntryRecord>;
  }): Promise<PciVaultEntryRecord> {
    const existing = this.rows.get(args.where.tokenId);
    if (!existing) {
      throw new PciVaultStoreError('TOKEN_NOT_FOUND', `token ${args.where.tokenId} not found`);
    }
    const merged: PciVaultEntryRecord = {
      ...existing,
      ...args.data,
    };
    this.rows.set(existing.tokenId, cloneRecord(merged));
    return cloneRecord(merged);
  }
}

export interface PciVaultEntryPrismaStoreOptions {
  delegate?: PciVaultPrismaDelegate;
  flags?: PciVaultFlagEvaluator;
  plan?: PciVaultEntryPlan;
  events?: PciVaultEntryEvents;
  now?: () => Date;
}

export interface StorePciVaultTokenResult {
  record: PciVaultEntryRecord;
  replayed: boolean;
}

export class PciVaultEntryPrismaStore {
  private readonly delegate: PciVaultPrismaDelegate;
  private readonly flags: PciVaultFlagEvaluator;
  private readonly plan?: PciVaultEntryPlan;
  readonly events: PciVaultEntryEvents;
  private readonly now: () => Date;
  private readonly idempotency = new Map<string, { digest: string; record: PciVaultEntryRecord }>();

  constructor(options: PciVaultEntryPrismaStoreOptions = {}) {
    this.delegate = options.delegate ?? new InMemoryPciVaultPrismaDelegate();
    this.flags = options.flags ?? featureFlags;
    this.plan = options.plan;
    this.events = options.events ?? createPciVaultEntryEvents(() => {});
    this.now = options.now ?? (() => new Date());
  }

  /** Check whether `pci-vault-entry` is enabled for a tenant (and optional kind). */
  isEnabledFor(tenantId: string, kind?: PciVaultTokenKind): { enabled: boolean; reason: string; maxTokensPerCustomer: number } {
    const runtimeEnabled = this.flags.evaluate(PCI_VAULT_ENTRY_FLAG, tenantId);
    if (!runtimeEnabled) {
      return { enabled: false, reason: 'runtime_flag_disabled', maxTokensPerCustomer: this.plan?.maxTokensPerCustomer ?? 25 };
    }
    if (this.plan) {
      const evaluation = evaluatePciVaultEntryPlan(this.plan, { tenantId, kind });
      return {
        enabled: evaluation.allowed,
        reason: evaluation.reason,
        maxTokensPerCustomer: evaluation.maxTokensPerCustomer,
      };
    }
    return { enabled: true, reason: 'runtime_flag_enabled', maxTokensPerCustomer: 25 };
  }

  async createEntry(
    input: PciVaultTokenInput,
    options: { idempotencyKey?: string; correlationId?: string } = {},
  ): Promise<StorePciVaultTokenResult> {
    let validated;
    try {
      validated = validatePciVaultTokenInput(input);
    } catch (error) {
      if (error instanceof PciVaultPlanError) {
        const code: PciVaultStoreErrorCode =
          error.code === 'SENSITIVE_FIELD_REJECTED' ? 'SENSITIVE_FIELD_REJECTED' : 'INVALID_INPUT';
        this.events.emit('pci_vault_entry_flag.rejected', {
          code,
          correlationId: options.correlationId,
        });
        throw new PciVaultStoreError(code, error.message);
      }
      throw error;
    }

    const gate = this.isEnabledFor(validated.tenantId, validated.kind);
    if (!gate.enabled) {
      this.events.emit('pci_vault_entry_flag.flag_denied', {
        tenantId: validated.tenantId,
        kind: validated.kind,
        reason: gate.reason,
        correlationId: options.correlationId,
      });
      throw new PciVaultStoreError(
        'FEATURE_DISABLED',
        `pci-vault-entry is not enabled for tenant ${validated.tenantId} (${gate.reason})`,
        { flag: PCI_VAULT_ENTRY_FLAG, reason: gate.reason },
      );
    }

    const scopedKey = options.idempotencyKey ? `${validated.tenantId}:${options.idempotencyKey}` : null;
    const digest = createHash('sha256').update(JSON.stringify(validated)).digest('hex');

    if (scopedKey) {
      const cached = this.idempotency.get(scopedKey);
      if (cached) {
        if (cached.digest !== digest) {
          this.events.emit('pci_vault_entry_flag.rejected', {
            code: 'IDEMPOTENCY_CONFLICT',
            tenantId: validated.tenantId,
            correlationId: options.correlationId,
          });
          throw new PciVaultStoreError(
            'IDEMPOTENCY_CONFLICT',
            'idempotencyKey already used with a different PCI vault token payload',
          );
        }
        this.events.emit('pci_vault_entry_flag.replayed', {
          tenantId: validated.tenantId,
          tokenId: cached.record.tokenId,
          correlationId: options.correlationId,
        });
        return { record: cloneRecord(cached.record), replayed: true };
      }
    }

    const existing = await this.delegate.findUnique({ where: { tokenId: validated.tokenId } });
    if (existing) {
      this.events.emit('pci_vault_entry_flag.rejected', {
        code: 'TOKEN_EXISTS',
        tenantId: validated.tenantId,
        tokenId: validated.tokenId,
        correlationId: options.correlationId,
      });
      throw new PciVaultStoreError('TOKEN_EXISTS', `token ${validated.tokenId} already exists`);
    }

    const activeCount = await this.delegate.count({
      where: {
        tenantId: validated.tenantId,
        customerId: validated.customerId,
        status: 'active',
      },
    });
    if (activeCount >= gate.maxTokensPerCustomer) {
      this.events.emit('pci_vault_entry_flag.quota_exceeded', {
        tenantId: validated.tenantId,
        customerId: validated.customerId,
        activeCount,
        limit: gate.maxTokensPerCustomer,
        correlationId: options.correlationId,
      });
      throw new PciVaultStoreError(
        'QUOTA_EXCEEDED',
        `customer ${validated.customerId} reached maximum active tokens (${gate.maxTokensPerCustomer})`,
        { activeCount, limit: gate.maxTokensPerCustomer },
      );
    }

    const now = this.now();
    const record = await this.delegate.create({
      data: {
        tokenId: validated.tokenId,
        tenantId: validated.tenantId,
        customerId: validated.customerId,
        kind: validated.kind,
        last4: validated.last4,
        brand: validated.brand,
        fingerprintSha256: validated.fingerprintSha256,
        status: 'active',
        createdAt: now,
        updatedAt: now,
        expiresAt: validated.expiresAt ? new Date(validated.expiresAt * 1000) : null,
        revokedAt: null,
        revokeReason: null,
      },
    });

    if (scopedKey) {
      this.idempotency.set(scopedKey, { digest, record: cloneRecord(record) });
    }

    this.events.emit('pci_vault_entry_flag.stored', {
      tenantId: record.tenantId,
      tokenId: record.tokenId,
      kind: record.kind,
      last4: record.last4,
      correlationId: options.correlationId,
    });
    return { record, replayed: false };
  }

  async revokeEntry(
    tenantId: string,
    tokenId: string,
    reason = 'operator_revoked',
    correlationId?: string,
  ): Promise<PciVaultEntryRecord> {
    const existing = await this.delegate.findUnique({ where: { tokenId } });
    if (!existing || existing.tenantId !== tenantId) {
      throw new PciVaultStoreError('TOKEN_NOT_FOUND', `token ${tokenId} not found`);
    }
    if (existing.status === 'revoked') {
      return existing;
    }
    const now = this.now();
    const updated = await this.delegate.update({
      where: { tokenId },
      data: {
        status: 'revoked',
        revokedAt: now,
        updatedAt: now,
        revokeReason: reason.slice(0, 120),
      },
    });
    this.events.emit('pci_vault_entry_flag.revoked', {
      tenantId,
      tokenId,
      reason: updated.revokeReason,
      correlationId,
    });
    return updated;
  }

  async listCustomerEntries(
    tenantId: string,
    customerId: string,
    status: PciVaultRecordStatus = 'active',
  ): Promise<PciVaultEntryRecord[]> {
    return this.delegate.findMany({ where: { tenantId, customerId, status } });
  }
}
