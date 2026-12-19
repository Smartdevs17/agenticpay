/**
 * PCI vault entry extraction with strategy-pattern dispatch (#1765).
 *
 * The mobile app collects card and bank account details only to send them to
 * the PCI vault for tokenization. Each entry kind is a strategy that validates
 * its own fields and returns a display-safe model plus the vault payload. Raw
 * values (PAN, CVV, account number) never leave the payload object and are not
 * present in the model or in the observability events.
 */

export type PciEntryKind = 'card' | 'bank_account';

export type PciVaultErrorCode =
  | 'UNSUPPORTED_ENTRY'
  | 'INVALID_CARD'
  | 'EXPIRED_CARD'
  | 'INVALID_BANK_ACCOUNT'
  | 'INVALID_ENTRY';

export class PciVaultEntryError extends Error {
  readonly code: PciVaultErrorCode;

  constructor(code: PciVaultErrorCode, message: string) {
    super(message);
    this.name = 'PciVaultEntryError';
    this.code = code;
  }
}

function fail(code: PciVaultErrorCode, message: string): never {
  throw new PciVaultEntryError(code, message);
}

export interface CardEntryInput {
  kind: 'card';
  pan: string;
  expiryMonth: number;
  expiryYear: number;
  cvv?: string;
  cardholderName?: string;
}

export interface BankAccountEntryInput {
  kind: 'bank_account';
  accountNumber: string;
  routingNumber: string;
  accountHolder: string;
  country?: string;
}

export type PciEntryInput = CardEntryInput | BankAccountEntryInput;

export interface PciVaultEntryModel {
  kind: PciEntryKind;
  /** Non-sensitive label for the UI, for example "Visa ending 4242". */
  label: string;
  last4: string;
  /** Display mask, never the raw value. */
  masked: string;
  brand?: string;
  /** Only the vault sees this payload; do not log or persist it. */
  vaultPayload: Record<string, string | number>;
}

export interface PciVaultEntryStrategy {
  readonly kind: PciEntryKind;
  build(input: Record<string, unknown>, now: Date): PciVaultEntryModel;
}

export type PciEntryEventName = 'pci_vault_entry.validated' | 'pci_vault_entry.rejected';

export interface PciEntryEvents {
  emit(event: { name: PciEntryEventName; kind?: string; reason?: string }): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createPciEntryEvents(
  write: (line: string) => void = (line) => console.info(line),
): PciEntryEvents {
  const counters = new Map<string, number>();
  return {
    emit(event) {
      const key = event.reason ? `${event.name}.${event.reason}` : event.name;
      counters.set(key, (counters.get(key) ?? 0) + 1);
      try {
        write(JSON.stringify({ service: 'pci-vault-entry', event: event.name, ...event }));
      } catch {
        // Observability must never block entry validation.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

const CARD_BRANDS: Array<{ brand: string; prefix: RegExp; lengths: number[] }> = [
  { brand: 'Visa', prefix: /^4/, lengths: [13, 16, 19] },
  { brand: 'Mastercard', prefix: /^(5[1-5]|2[2-7])/, lengths: [16] },
  { brand: 'Amex', prefix: /^3[47]/, lengths: [15] },
  { brand: 'Discover', prefix: /^(6011|65)/, lengths: [16, 19] },
];

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = digits.charCodeAt(i) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

function digitsOnly(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/[\s-]/g, '');
  if (digits.length === 0 || digits.length > maxLength || !/^\d+$/.test(digits)) return null;
  return digits;
}

const cardStrategy: PciVaultEntryStrategy = {
  kind: 'card',
  build(input, now) {
    const pan = digitsOnly(input.pan, 19);
    if (!pan || !luhnValid(pan)) fail('INVALID_CARD', 'card number failed validation');
    const brand = CARD_BRANDS.find((candidate) => candidate.prefix.test(pan) && candidate.lengths.includes(pan.length));
    if (!brand) fail('INVALID_CARD', 'card brand or length is not supported');

    const month = input.expiryMonth;
    const year = input.expiryYear;
    if (typeof month !== 'number' || typeof year !== 'number' || !Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2000 || year > 2100) {
      fail('INVALID_CARD', 'expiry date is invalid');
    }
    const nowYear = now.getUTCFullYear();
    const nowMonth = now.getUTCMonth() + 1;
    if (year < nowYear || (year === nowYear && month < nowMonth)) fail('EXPIRED_CARD', 'card has expired');

    const cvv = typeof input.cvv === 'string' ? input.cvv : undefined;
    if (cvv !== undefined && !new RegExp(`^\\d{${brand.brand === 'Amex' ? 4 : 3}}$`).test(cvv)) {
      fail('INVALID_CARD', 'security code is invalid');
    }
    const last4 = pan.slice(-4);
    const payload: Record<string, string | number> = {
      kind: 'card',
      pan,
      expiryMonth: month,
      expiryYear: year,
      brand: brand.brand,
    };
    if (cvv !== undefined) payload.cvv = cvv;
    if (typeof input.cardholderName === 'string' && input.cardholderName.trim().length > 0) {
      payload.cardholderName = input.cardholderName.trim().slice(0, 128);
    }
    return {
      kind: 'card',
      label: `${brand.brand} ending ${last4}`,
      last4,
      masked: `**** **** **** ${last4}`,
      brand: brand.brand,
      vaultPayload: payload,
    };
  },
};

const bankAccountStrategy: PciVaultEntryStrategy = {
  kind: 'bank_account',
  build(input) {
    const accountNumber = digitsOnly(input.accountNumber, 17);
    if (!accountNumber || accountNumber.length < 4) fail('INVALID_BANK_ACCOUNT', 'account number is invalid');
    const routingNumber = digitsOnly(input.routingNumber, 9);
    if (!routingNumber || routingNumber.length !== 9) fail('INVALID_BANK_ACCOUNT', 'routing number must have 9 digits');
    if (typeof input.accountHolder !== 'string' || input.accountHolder.trim().length < 2) {
      fail('INVALID_BANK_ACCOUNT', 'account holder name is required');
    }
    const last4 = accountNumber.slice(-4);
    return {
      kind: 'bank_account',
      label: `Bank account ending ${last4}`,
      last4,
      masked: `****${last4}`,
      vaultPayload: {
        kind: 'bank_account',
        accountNumber,
        routingNumber,
        accountHolder: input.accountHolder.trim().slice(0, 128),
        ...(typeof input.country === 'string' ? { country: input.country.trim().toUpperCase().slice(0, 2) } : {}),
      },
    };
  },
};

export class PciVaultEntryRegistry {
  private readonly strategies = new Map<PciEntryKind, PciVaultEntryStrategy>();

  constructor(strategies: readonly PciVaultEntryStrategy[] = [cardStrategy, bankAccountStrategy]) {
    for (const strategy of strategies) this.register(strategy);
  }

  register(strategy: PciVaultEntryStrategy): this {
    if (!strategy || typeof strategy.kind !== 'string' || typeof strategy.build !== 'function') {
      throw new PciVaultEntryError('INVALID_ENTRY', 'invalid PCI entry strategy');
    }
    this.strategies.set(strategy.kind, strategy);
    return this;
  }

  kinds(): PciEntryKind[] {
    return [...this.strategies.keys()];
  }

  build(input: PciEntryInput, now: Date = new Date(), events: PciEntryEvents = createPciEntryEvents()): PciVaultEntryModel {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      events.emit({ name: 'pci_vault_entry.rejected', reason: 'invalid_entry' });
      fail('INVALID_ENTRY', 'vault entry must be an object');
    }
    const kind = (input as { kind?: unknown }).kind;
    const strategy = typeof kind === 'string' ? this.strategies.get(kind as PciEntryKind) : undefined;
    if (!strategy) {
      events.emit({ name: 'pci_vault_entry.rejected', kind: typeof kind === 'string' ? kind.slice(0, 32) : undefined, reason: 'unsupported_entry' });
      fail('UNSUPPORTED_ENTRY', `unsupported vault entry kind: ${String(kind).slice(0, 32)}`);
    }
    try {
      const model = strategy.build(input as unknown as Record<string, unknown>, now);
      events.emit({ name: 'pci_vault_entry.validated', kind: strategy.kind });
      return model;
    } catch (err) {
      events.emit({
        name: 'pci_vault_entry.rejected',
        kind: strategy.kind,
        reason: err instanceof PciVaultEntryError ? err.code.toLowerCase() : 'invalid_entry',
      });
      throw err;
    }
  }
}

export function createPciVaultEntry(
  input: PciEntryInput,
  options: { now?: Date; events?: PciEntryEvents; registry?: PciVaultEntryRegistry } = {},
): PciVaultEntryModel {
  const registry = options.registry ?? new PciVaultEntryRegistry();
  return registry.build(input, options.now ?? new Date(), options.events ?? createPciEntryEvents());
}
