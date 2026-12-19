/**
 * PCI vault entry webhook receiver with strategy-pattern dispatch (#1765).
 *
 * The PCI vault calls this webhook after tokenizing a card or bank account.
 * The payload carries only token references and non-sensitive labels; raw card
 * or account data (PAN, CVV, account number and similar) is refused outright,
 * so a misconfigured vault or a malicious sender cannot push the backend into
 * PCI scope.
 *
 * Each event type maps to a strategy in a dispatch table:
 *
 *   vault.token.created   register a token reference
 *   vault.token.revoked   mark an existing token revoked
 *
 * New event types are added through `registerStrategy` without editing the
 * existing handlers. Deliveries are signed with HMAC-SHA256:
 *
 *   x-pci-vault-signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
 *
 * Event ids are processed once; a retry gets the original result with
 * `duplicate: true`. Every decision logs one structured `pci_vault_entry.*`
 * line and increments counters.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const PCI_VAULT_SIGNATURE_HEADER = 'x-pci-vault-signature';
export const PCI_VAULT_SIGNATURE_TOLERANCE_SECONDS = 300;
export const MIN_PCI_VAULT_SECRET_LENGTH = 32;
export const MAX_PCI_VAULT_BODY_BYTES = 16 * 1024;

const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOKEN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const LAST4 = /^\d{4}$/;
const HEX64 = /^[0-9a-f]{64}$/;
// Field names that would put raw card or bank data in the backend. Refused at any depth.
const SENSITIVE_FIELDS = new Set([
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

export type PciVaultTokenKind = 'card' | 'bank_account';

export interface PciVaultToken {
  tokenId: string;
  kind: PciVaultTokenKind;
  brand?: string;
  last4: string;
  customerId: string;
  paymentMethodId?: string;
  createdAt: number;
  status: 'active' | 'revoked';
  revokedAt?: number;
  revokeReason?: string;
}

export type PciVaultWebhookStatus = 200 | 400 | 401 | 404 | 409 | 413 | 422 | 503;

export type PciVaultWebhookErrorCode =
  | 'WEBHOOK_UNCONFIGURED'
  | 'INVALID_SIGNATURE'
  | 'REQUEST_TOO_LARGE'
  | 'INVALID_JSON'
  | 'INVALID_EVENT'
  | 'SENSITIVE_FIELD_REJECTED'
  | 'TOKEN_NOT_FOUND'
  | 'TOKEN_EXISTS';

export interface PciVaultWebhookResult {
  status: PciVaultWebhookStatus;
  duplicate?: boolean;
  body: Record<string, unknown>;
}

export interface PciVaultEvent {
  id: string;
  type: string;
  data: Record<string, unknown>;
}

export interface PciVaultStrategyContext {
  tokens: Map<string, PciVaultToken>;
  nowSeconds: number;
}

export interface PciVaultEventStrategy {
  readonly type: string;
  apply(event: PciVaultEvent, context: PciVaultStrategyContext): PciVaultWebhookResult;
}

export interface PciVaultMetrics {
  received: number;
  invalidSignature: Record<string, number>;
  duplicates: number;
  invalid: number;
  applied: Record<string, number>;
  refused: Record<string, number>;
}

export interface PciVaultReceiverOptions {
  /** Shared secrets, newest first. Defaults to PCI_VAULT_WEBHOOK_SECRETS. */
  secrets?: readonly string[];
  now?: () => number;
  log?: (line: string) => void;
  toleranceSeconds?: number;
  maxRememberedEvents?: number;
}

function errorResult(status: PciVaultWebhookStatus, code: PciVaultWebhookErrorCode, extra: Record<string, unknown> = {}): PciVaultWebhookResult {
  return { status, body: { error: { code, ...extra } } };
}

export function parsePciVaultSecrets(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= MIN_PCI_VAULT_SECRET_LENGTH);
}

export function signPciVaultPayload(secret: string, rawBody: string, timestampSeconds: number): string {
  const mac = createHmac('sha256', secret).update(`${timestampSeconds}.${rawBody}`).digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
}

export type PciVaultSignatureResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: 'missing' | 'malformed' | 'stale' | 'mismatch' | 'unconfigured' };

export function verifyPciVaultSignature(
  header: string | undefined,
  rawBody: string | undefined,
  secrets: readonly string[],
  nowSeconds: number,
  toleranceSeconds = PCI_VAULT_SIGNATURE_TOLERANCE_SECONDS,
): PciVaultSignatureResult {
  if (secrets.length === 0) return { ok: false, reason: 'unconfigured' };
  if (!header || rawBody === undefined) return { ok: false, reason: 'missing' };
  if (header.length > 1024) return { ok: false, reason: 'malformed' };

  let timestamp: number | undefined;
  const candidates: Buffer[] = [];
  for (const part of header.split(',')) {
    const [key, value] = part.trim().split('=', 2);
    if (key === 't' && /^\d{1,12}$/.test(value ?? '')) timestamp = Number(value);
    else if (key === 'v1' && HEX64.test(value ?? '')) candidates.push(Buffer.from(value, 'hex'));
  }
  if (timestamp === undefined || candidates.length === 0 || candidates.length > 4) return { ok: false, reason: 'malformed' };
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return { ok: false, reason: 'stale' };

  for (const secret of secrets) {
    const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest();
    if (candidates.some((candidate) => timingSafeEqual(candidate, expected))) return { ok: true, timestamp };
  }
  return { ok: false, reason: 'mismatch' };
}

/** True when any key in the payload names raw card or bank data. */
export function findSensitiveField(value: unknown, path = ''): string | null {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findSensitiveField(value[index], `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (SENSITIVE_FIELDS.has(key.toLowerCase()) || SENSITIVE_FIELDS.has(normalized)) {
      return path ? `${path}.${key}` : key;
    }
    const found = findSensitiveField(child, path ? `${path}.${key}` : key);
    if (found) return found;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateField(data: Record<string, unknown>, key: string, pattern: RegExp): string | null {
  const value = data[key];
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

const tokenCreatedStrategy: PciVaultEventStrategy = {
  type: 'vault.token.created',
  apply(event, context) {
    const tokenId = validateField(event.data, 'tokenId', TOKEN_ID);
    const kind = event.data.kind;
    const last4 = validateField(event.data, 'last4', LAST4);
    const customerId = validateField(event.data, 'customerId', ID);
    const brand = event.data.brand;
    const paymentMethodId = event.data.paymentMethodId;
    if (!tokenId || (kind !== 'card' && kind !== 'bank_account') || !last4 || !customerId) {
      return errorResult(422, 'INVALID_EVENT');
    }
    if (brand !== undefined && (typeof brand !== 'string' || brand.length === 0 || brand.length > 32)) {
      return errorResult(422, 'INVALID_EVENT');
    }
    if (paymentMethodId !== undefined && (typeof paymentMethodId !== 'string' || !ID.test(paymentMethodId))) {
      return errorResult(422, 'INVALID_EVENT');
    }
    if (context.tokens.has(tokenId)) return errorResult(409, 'TOKEN_EXISTS');
    const token: PciVaultToken = {
      tokenId,
      kind,
      last4,
      customerId,
      createdAt: context.nowSeconds,
      status: 'active',
    };
    if (typeof brand === 'string') token.brand = brand;
    if (typeof paymentMethodId === 'string') token.paymentMethodId = paymentMethodId;
    context.tokens.set(tokenId, token);
    return { status: 200, body: { data: { tokenId, status: 'active' } } };
  },
};

const tokenRevokedStrategy: PciVaultEventStrategy = {
  type: 'vault.token.revoked',
  apply(event, context) {
    const tokenId = validateField(event.data, 'tokenId', TOKEN_ID);
    const reason = event.data.reason;
    if (!tokenId || (reason !== undefined && (typeof reason !== 'string' || reason.length === 0 || reason.length > 128))) {
      return errorResult(422, 'INVALID_EVENT');
    }
    const token = context.tokens.get(tokenId);
    if (!token) return errorResult(404, 'TOKEN_NOT_FOUND');
    token.status = 'revoked';
    token.revokedAt = context.nowSeconds;
    if (typeof reason === 'string') token.revokeReason = reason;
    return { status: 200, body: { data: { tokenId, status: 'revoked' } } };
  },
};

export class PciVaultWebhookReceiver {
  readonly metrics: PciVaultMetrics = { received: 0, invalidSignature: {}, duplicates: 0, invalid: 0, applied: {}, refused: {} };
  private readonly secrets: readonly string[];
  private readonly strategies = new Map<string, PciVaultEventStrategy>();
  private readonly tokens = new Map<string, PciVaultToken>();
  private readonly seen = new Map<string, { status: PciVaultWebhookStatus; body: Record<string, unknown> }>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly toleranceSeconds: number;
  private readonly maxRememberedEvents: number;

  constructor(options: PciVaultReceiverOptions = {}) {
    this.secrets = options.secrets ?? parsePciVaultSecrets(process.env.PCI_VAULT_WEBHOOK_SECRETS);
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line: string) => console.info(line));
    this.toleranceSeconds = options.toleranceSeconds ?? PCI_VAULT_SIGNATURE_TOLERANCE_SECONDS;
    this.maxRememberedEvents = options.maxRememberedEvents ?? 50_000;
    this.strategies.set(tokenCreatedStrategy.type, tokenCreatedStrategy);
    this.strategies.set(tokenRevokedStrategy.type, tokenRevokedStrategy);
  }

  /** Register or replace a handler for one event type. */
  registerStrategy(strategy: PciVaultEventStrategy): this {
    if (!strategy || typeof strategy.type !== 'string' || strategy.type.length === 0 || typeof strategy.apply !== 'function') {
      throw new Error('invalid PCI vault strategy');
    }
    this.strategies.set(strategy.type, strategy);
    return this;
  }

  getToken(tokenId: string): PciVaultToken | undefined {
    const token = this.tokens.get(tokenId);
    return token ? { ...token } : undefined;
  }

  handle(rawBody: string | undefined, signatureHeader: string | undefined): PciVaultWebhookResult {
    this.metrics.received += 1;
    const nowSeconds = Math.floor(this.now() / 1000);
    if (typeof rawBody === 'string' && Buffer.byteLength(rawBody, 'utf8') > MAX_PCI_VAULT_BODY_BYTES) {
      this.metrics.invalid += 1;
      return errorResult(413, 'REQUEST_TOO_LARGE');
    }

    const signature = verifyPciVaultSignature(signatureHeader, rawBody, this.secrets, nowSeconds, this.toleranceSeconds);
    if (!signature.ok) {
      this.metrics.invalidSignature[signature.reason] = (this.metrics.invalidSignature[signature.reason] ?? 0) + 1;
      const status: PciVaultWebhookStatus = signature.reason === 'unconfigured' ? 503 : 401;
      this.emit('pci_vault_entry.signature_rejected', { reason: signature.reason, status });
      return errorResult(status, signature.reason === 'unconfigured' ? 'WEBHOOK_UNCONFIGURED' : 'INVALID_SIGNATURE');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody!);
    } catch {
      this.metrics.invalid += 1;
      return errorResult(400, 'INVALID_JSON');
    }
    if (!isRecord(parsed) || typeof parsed.id !== 'string' || !EVENT_ID.test(parsed.id) || typeof parsed.type !== 'string' || !isRecord(parsed.data)) {
      this.metrics.invalid += 1;
      return errorResult(400, 'INVALID_EVENT');
    }

    const previous = this.seen.get(parsed.id);
    if (previous) {
      this.metrics.duplicates += 1;
      this.emit('pci_vault_entry.duplicate', { eventId: parsed.id, type: parsed.type });
      return { status: previous.status, duplicate: true, body: previous.body };
    }

    const sensitive = findSensitiveField(parsed.data);
    if (sensitive) {
      this.metrics.refused.sensitive_field = (this.metrics.refused.sensitive_field ?? 0) + 1;
      this.emit('pci_vault_entry.refused', { eventId: parsed.id, type: parsed.type, reason: 'sensitive_field' });
      return errorResult(422, 'SENSITIVE_FIELD_REJECTED', { field: sensitive });
    }

    const strategy = this.strategies.get(parsed.type);
    if (!strategy) {
      this.metrics.invalid += 1;
      this.emit('pci_vault_entry.unknown_event', { eventId: parsed.id, type: parsed.type.slice(0, 64) });
      return errorResult(400, 'INVALID_EVENT', { reason: 'unknown_type' });
    }

    const result = strategy.apply(parsed as unknown as PciVaultEvent, { tokens: this.tokens, nowSeconds });
    this.remember(parsed.id, result);
    if (result.status === 200) {
      this.metrics.applied[parsed.type] = (this.metrics.applied[parsed.type] ?? 0) + 1;
      this.emit('pci_vault_entry.applied', { eventId: parsed.id, type: parsed.type });
    } else {
      const code = String((result.body.error as { code?: unknown } | undefined)?.code ?? 'REFUSED');
      this.metrics.refused[code] = (this.metrics.refused[code] ?? 0) + 1;
      this.emit('pci_vault_entry.refused', { eventId: parsed.id, type: parsed.type, reason: code });
    }
    return result;
  }

  private remember(eventId: string, result: PciVaultWebhookResult): void {
    if (this.seen.size >= this.maxRememberedEvents) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    this.seen.set(eventId, { status: result.status, body: result.body });
  }

  private emit(event: string, fields: Record<string, unknown>): void {
    try {
      this.log(JSON.stringify({ service: 'pci-vault-entry', event, ...fields }));
    } catch {
      // Logging must never change the webhook response.
    }
  }
}
