import type { Money } from './contract.js';

// Amounts come from numeric(20, 8) columns as text. Summing them as scaled
// integers keeps every digit; floats would not.
const SCALE = 8;
const FACTOR = 10n ** BigInt(SCALE);
const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;

export function toUnits(amount: string): bigint {
  const match = DECIMAL.exec(amount.trim());
  if (!match) throw new Error(`Not a decimal amount: ${amount}`);
  const [, sign, whole, fraction = ''] = match;
  if (fraction.length > SCALE) throw new Error(`More than ${SCALE} decimal places: ${amount}`);
  const units = BigInt(whole) * FACTOR + BigInt(fraction.padEnd(SCALE, '0'));
  return sign ? -units : units;
}

export function fromUnits(units: bigint): string {
  const negative = units < 0n;
  const absolute = negative ? -units : units;
  const whole = absolute / FACTOR;
  const fraction = (absolute % FACTOR).toString().padStart(SCALE, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

export class CurrencyTotals {
  private readonly totals = new Map<string, bigint>();

  add(currency: string, amount: string): void {
    this.totals.set(currency, (this.totals.get(currency) ?? 0n) + toUnits(amount));
  }

  /** Largest amount first, then by currency code. */
  toMoney(): Money[] {
    return [...this.totals.entries()]
      .sort(([currencyA, a], [currencyB, b]) => (a === b ? currencyA.localeCompare(currencyB) : a > b ? -1 : 1))
      .map(([currency, units]) => ({ currency, amount: fromUnits(units) }));
  }
}
