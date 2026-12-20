/**
 * Quota snapshot contract (#1742).
 *
 * Shared data model for signed, hash-chained quota snapshots. A snapshot
 * records a tenant's quota usage for every key in one weekly quota window at a
 * point in time. The signing, verification and audit-trail logic lives in
 * `contracts/receipt_chain/quota_snapshot`.
 *
 * This file has no dependencies so backend services, workers, the developer
 * portal and clients can all share the same types and constants.
 */

export const QUOTA_SNAPSHOT_FORMAT = 'agenticpay.quota-snapshot.v1';
export const QUOTA_SNAPSHOT_GENESIS_DIGEST = '0'.repeat(64);
export const MAX_QUOTA_SNAPSHOT_KEYS = 1000;

export interface QuotaSnapshotKeyUsage {
  keyId: string;
  /** Weekly cap in units, a positive integer. */
  cap: number;
  /** Units consumed in the week, 0..cap. */
  used: number;
  /** Always `cap - used`; stored so tampering is detectable. */
  remaining: number;
}

export interface QuotaSnapshotInput {
  tenantId: string;
  /** Unix seconds inside `[weekStart, resetsAt)`. */
  capturedAt: number;
  /** ISO 8601 timestamp for the start of the weekly quota window. */
  weekStart: string;
  /** ISO 8601 timestamp for the end of the weekly quota window. */
  resetsAt: string;
  keys: QuotaSnapshotKeyUsage[];
}

export interface QuotaSnapshot {
  format: typeof QUOTA_SNAPSHOT_FORMAT;
  tenantId: string;
  /** Position in the audit chain, starting at 0 for the genesis snapshot. */
  sequence: number;
  /** Unix seconds inside `[weekStart, resetsAt)`. */
  capturedAt: number;
  weekStart: string;
  resetsAt: string;
  /** Canonical order: sorted by `keyId`, each key listed once. */
  keys: QuotaSnapshotKeyUsage[];
}

export interface QuotaSnapshotAuditEntry {
  snapshot: QuotaSnapshot;
  previousDigest: string;
  digest: string;
  kid: string;
  signature: string;
}

export interface QuotaSnapshotChainAnchor {
  digest: string;
  sequence: number;
  /** Optional timestamp of the anchored snapshot, used to check time order. */
  capturedAt?: number;
}

export type QuotaSnapshotErrorCode =
  | 'MALFORMED'
  | 'DUPLICATE_KEY'
  | 'WINDOW_OUT_OF_RANGE'
  | 'KEYRING_INVALID'
  | 'UNKNOWN_KID'
  | 'RETIRED_KID'
  | 'BAD_SIGNATURE'
  | 'SEQUENCE_GAP'
  | 'CHAIN_BROKEN'
  | 'DIGEST_MISMATCH'
  | 'TENANT_MISMATCH'
  | 'TIME_ROLLBACK';

export type QuotaSnapshotVerification =
  | {
      ok: true;
      entries: number;
      headDigest: string;
      /** Kids that verified but are no longer the active signing key. */
      retiringKids: string[];
    }
  | {
      ok: false;
      /** Index of the first entry that failed verification. */
      brokenAt: number;
      code: QuotaSnapshotErrorCode;
      message: string;
    };

export interface QuotaSnapshotMetrics {
  signed: number;
  verified: number;
  rejected: Partial<Record<QuotaSnapshotErrorCode, number>>;
}

export type QuotaSnapshotEvent =
  | {
      type: 'quota_snapshot.signed';
      tenantId: string;
      sequence: number;
      capturedAt: number;
      kid: string;
      keys: number;
    }
  | {
      type: 'quota_snapshot.verified';
      tenantId: string;
      entries: number;
      headDigest: string;
      retiringKids: string[];
    }
  | {
      type: 'quota_snapshot.rejected';
      code: QuotaSnapshotErrorCode;
      tenantId?: string;
    };
