/**
 * Signed, hash-chained audit trail for the transaction search index (#1748).
 *
 * Every change to the on-device index and every search appends one entry.
 * Each entry's digest commits to the previous digest, and the digest is
 * signed with a device key, so removing, reordering or editing an entry, or
 * forging one without the key, is detected by `verifyTransactionAuditTrail`.
 * Searches are recorded by a digest of the normalised query, never the text
 * the user typed. Everything uses Web Crypto, so it runs the same in React
 * Native (with a Web Crypto polyfill), Node and the browser.
 */

export const TRANSACTION_AUDIT_GENESIS_DIGEST = '0'.repeat(64);

export type TransactionAuditAction = 'upsert' | 'remove' | 'rebuild' | 'search';

export interface TransactionAuditEntry {
  seq: number;
  action: TransactionAuditAction;
  accountId: string;
  /** Transaction id for upsert/remove, query digest for search, `*` for rebuild. */
  subject: string;
  /** Result count for searches, record count for rebuilds, 1 otherwise. */
  count: number;
  /** ISO timestamp. */
  at: string;
  previousDigest: string;
  digest: string;
  keyId: string;
  /** base64url signature over `digest`. */
  signature: string;
}

export interface TransactionAuditSigner {
  readonly keyId: string;
  sign(message: Uint8Array): Promise<string>;
  verify(message: Uint8Array, signature: string): Promise<boolean>;
}

export type TransactionAuditFailure = 'sequence_gap' | 'chain_broken' | 'digest_mismatch' | 'unknown_key' | 'bad_signature';

export type TransactionAuditVerification =
  | { valid: true; entries: number; headDigest: string }
  | { valid: false; seq: number; reason: TransactionAuditFailure };

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function base64url(bytes: ArrayBuffer): string {
  let binary = '';
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return null;
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  try {
    return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** Web Crypto wants bytes backed by a plain ArrayBuffer. */
function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

export async function sha256Hex(value: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
}

/** Digest over a fixed field order, binding the entry to the previous digest. */
export async function digestTransactionAuditEntry(
  entry: Omit<TransactionAuditEntry, 'digest' | 'keyId' | 'signature'>,
): Promise<string> {
  return sha256Hex(
    JSON.stringify([
      'agenticpay.transaction-search-audit.v1',
      entry.seq,
      entry.action,
      entry.accountId,
      entry.subject,
      entry.count,
      entry.at,
      entry.previousDigest,
    ]),
  );
}

export const MIN_AUDIT_KEY_BYTES = 32;

/** HMAC-SHA256 signer over a device key kept in the platform keystore. */
export async function createHmacAuditSigner(keyId: string, keyBytes: Uint8Array): Promise<TransactionAuditSigner> {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) throw new Error('audit keyId is invalid');
  if (keyBytes.byteLength < MIN_AUDIT_KEY_BYTES) throw new Error(`audit key must be at least ${MIN_AUDIT_KEY_BYTES} bytes`);
  const key = await crypto.subtle.importKey('raw', copyBytes(keyBytes), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  return {
    keyId,
    async sign(message) {
      return base64url(await crypto.subtle.sign('HMAC', key, copyBytes(message)));
    },
    async verify(message, signature) {
      const bytes = fromBase64url(signature);
      if (!bytes || bytes.byteLength !== 32) return false;
      return crypto.subtle.verify('HMAC', key, copyBytes(bytes), copyBytes(message));
    },
  };
}

/**
 * Verify a contiguous run of entries. `anchorDigest` is the digest the first
 * entry must chain to: the genesis digest for a full trail, or the head
 * digest that was recorded when earlier entries were shipped and dropped.
 */
export async function verifyTransactionAuditTrail(
  entries: readonly TransactionAuditEntry[],
  signers: readonly TransactionAuditSigner[],
  anchorDigest = TRANSACTION_AUDIT_GENESIS_DIGEST,
): Promise<TransactionAuditVerification> {
  const byKey = new Map(signers.map((signer) => [signer.keyId, signer]));
  let previousDigest = anchorDigest;
  let expectedSeq = entries[0]?.seq ?? 1;
  for (const entry of entries) {
    if (entry.seq !== expectedSeq) return { valid: false, seq: entry.seq, reason: 'sequence_gap' };
    if (entry.previousDigest !== previousDigest) return { valid: false, seq: entry.seq, reason: 'chain_broken' };
    const digest = await digestTransactionAuditEntry(entry);
    if (digest !== entry.digest) return { valid: false, seq: entry.seq, reason: 'digest_mismatch' };
    const signer = byKey.get(entry.keyId);
    if (!signer) return { valid: false, seq: entry.seq, reason: 'unknown_key' };
    if (!(await signer.verify(encoder.encode(entry.digest), entry.signature))) {
      return { valid: false, seq: entry.seq, reason: 'bad_signature' };
    }
    previousDigest = entry.digest;
    expectedSeq += 1;
  }
  return { valid: true, entries: entries.length, headDigest: previousDigest };
}

export interface TransactionAuditTrailOptions {
  signer: TransactionAuditSigner;
  now?: () => Date;
  /** Oldest entries are dropped past this; `anchorDigest` moves with them. */
  maxEntries?: number;
}

/** Append-only trail. Appends are serialised so sequence numbers never interleave. */
export class TransactionAuditTrail {
  private readonly signer: TransactionAuditSigner;
  private readonly now: () => Date;
  private readonly maxEntries: number;
  private readonly log: TransactionAuditEntry[] = [];
  private tail: Promise<unknown> = Promise.resolve();
  private nextSeq = 1;
  private head = TRANSACTION_AUDIT_GENESIS_DIGEST;
  private anchor = TRANSACTION_AUDIT_GENESIS_DIGEST;

  constructor(options: TransactionAuditTrailOptions) {
    this.signer = options.signer;
    this.now = options.now ?? (() => new Date());
    this.maxEntries = options.maxEntries ?? 5_000;
  }

  append(action: TransactionAuditAction, accountId: string, subject: string, count: number): Promise<TransactionAuditEntry> {
    const run = this.tail.then(async () => {
      const unsigned = {
        seq: this.nextSeq,
        action,
        accountId,
        subject,
        count,
        at: this.now().toISOString(),
        previousDigest: this.head,
      };
      const digest = await digestTransactionAuditEntry(unsigned);
      const signature = await this.signer.sign(encoder.encode(digest));
      const entry: TransactionAuditEntry = { ...unsigned, digest, keyId: this.signer.keyId, signature };
      this.log.push(entry);
      this.nextSeq += 1;
      this.head = digest;
      while (this.log.length > this.maxEntries) this.anchor = this.log.shift()!.digest;
      return entry;
    });
    // Keep the chain usable after a failed signature; the failure still reaches the caller.
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Entries still held, oldest first. */
  entries(): TransactionAuditEntry[] {
    return this.log.map((entry) => ({ ...entry }));
  }

  /** Digest the first held entry chains to. */
  anchorDigest(): string {
    return this.anchor;
  }

  headDigest(): string {
    return this.head;
  }

  /** Hand entries up to `seq` to an uploader and forget them; returns them oldest first. */
  drain(uptoSeq: number): TransactionAuditEntry[] {
    const drained: TransactionAuditEntry[] = [];
    while (this.log.length > 0 && this.log[0].seq <= uptoSeq) {
      const entry = this.log.shift()!;
      this.anchor = entry.digest;
      drained.push(entry);
    }
    return drained;
  }

  verify(signers: readonly TransactionAuditSigner[] = [this.signer]): Promise<TransactionAuditVerification> {
    return verifyTransactionAuditTrail(this.log, signers, this.anchor);
  }
}
