import type { Money, RecentActivity } from './contract.js';
import { CurrencyTotals, fromUnits, toUnits } from './money.js';

export type ProjectStatus = 'draft' | 'active' | 'completed' | 'cancelled' | 'disputed';

export interface InvolvedProjectRow {
  status: ProjectStatus;
  totalAmount: string;
  currency: string;
  merchantIsFreelancer: boolean;
}

/** Revenue in one currency for one calendar month ("YYYY-MM") in the merchant's time zone. */
export interface RevenueTotalRow {
  month: string;
  currency: string;
  amount: string;
}

export interface ActivityPaymentRow {
  id: string;
  projectTitle: string | null;
  currency: string;
  amount: string;
  createdAt: Date;
}

export interface ProjectSummary {
  projects: { active: number; completed: number };
  totalEarnings: Money[];
  pendingPayments: Money[];
}

export interface RevenueMonth {
  month: string;
  revenue: Money[];
}

export function summarizeProjects(rows: readonly InvolvedProjectRow[]): ProjectSummary {
  let active = 0;
  let completed = 0;
  const earnings = new CurrencyTotals();
  const pending = new CurrencyTotals();

  for (const row of rows) {
    if (row.status === 'cancelled') continue;
    const isCompleted = row.status === 'completed';
    if (isCompleted) completed += 1;
    else active += 1;
    if (row.merchantIsFreelancer) {
      (isCompleted ? earnings : pending).add(row.currency, row.totalAmount);
    }
  }

  return {
    projects: { active, completed },
    totalEarnings: earnings.toMoney(),
    pendingPayments: pending.toMoney(),
  };
}

export function toRecentActivity(rows: readonly ActivityPaymentRow[]): RecentActivity[] {
  return rows.map((row) => ({
    paymentId: row.id,
    projectTitle: row.projectTitle,
    currency: row.currency,
    amount: fromUnits(toUnits(row.amount)),
    createdAt: row.createdAt.toISOString(),
  }));
}

const monthFormatters = new Map<string, Intl.DateTimeFormat>();

function monthFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = monthFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit' });
    monthFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/**
 * Only `UTC` and `Area/City` names, which Node and Postgres read alike. Postgres gives
 * an offset such as "+05:30" the opposite sign and some abbreviations another zone ("IST").
 */
export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone !== 'UTC' && !/^[A-Za-z]+\//.test(timeZone)) return false;
  try {
    monthFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** Calendar month of `date` in `timeZone`, as "YYYY-MM". */
function monthKey(date: Date, timeZone: string): string {
  const parts = monthFormatter(timeZone).formatToParts(date);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  return `${year}-${month}`;
}

// UTC offsets run from -12:00 to +14:00, so starting the query 14 hours
// before the first month's UTC midnight covers its local start in any zone.
const WIDEST_UTC_OFFSET_MS = 14 * 60 * 60 * 1000;

/** The last `count` months in `timeZone`, current month included, oldest first. */
export function revenueWindow(now: Date, count: number, timeZone: string): { months: string[]; since: Date } {
  const [year, month] = monthKey(now, timeZone).split('-').map(Number);
  const months: string[] = [];
  for (let offset = count - 1; offset >= 0; offset -= 1) {
    const date = new Date(Date.UTC(year, month - 1 - offset, 1));
    months.push(`${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  const [firstYear, firstMonth] = months[0].split('-').map(Number);
  const since = new Date(Date.UTC(firstYear, firstMonth - 1, 1) - WIDEST_UTC_OFFSET_MS);
  return { months, since };
}

/**
 * Every month in the window lists every currency seen in the window, with zero
 * where nothing settled, so a chart has no gaps. Totals outside the window are dropped.
 */
export function fillRevenueMonths(rows: readonly RevenueTotalRow[], months: readonly string[]): RevenueMonth[] {
  const byMonth = new Map(months.map((month) => [month, new Map<string, string>()]));
  const currencies = new Set<string>();

  for (const row of rows) {
    const amounts = byMonth.get(row.month);
    if (!amounts) continue;
    amounts.set(row.currency, fromUnits(toUnits(row.amount)));
    currencies.add(row.currency);
  }

  const ordered = [...currencies].sort();
  return [...byMonth].map(([month, amounts]) => ({
    month,
    revenue: ordered.map((currency) => ({ currency, amount: amounts.get(currency) ?? fromUnits(0n) })),
  }));
}
