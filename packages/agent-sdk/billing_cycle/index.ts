/**
 * Shared billing cycle scheduler & jurisdictional routing core (#1757).
 *
 * Computes deterministic UTC billing windows (with month-end clamping), exact
 * bigint minor-unit proration & tax calculation, and fail-closed jurisdictional
 * routing (region cluster, data residency zone, settlement rail, currency, and
 * sanctions/embargo screening). Dependency-free so it runs identically in SDKs,
 * edge workers, and backend services.
 */

export type BillingCadence = 'monthly' | 'quarterly' | 'annual';

export type SettlementRail =
  | 'ach'
  | 'sepa'
  | 'faster_payments'
  | 'pix'
  | 'stellar_usdc';

export type RegionCluster =
  | 'us-east'
  | 'eu-west'
  | 'uk-lon'
  | 'apac-sg'
  | 'af-west'
  | 'latam-sp';

export interface JurisdictionRouteRule {
  country: string; // ISO-3166 alpha-2 uppercase
  regionCluster: RegionCluster;
  dataResidencyZone: string;
  settlementRail: SettlementRail;
  billingCurrency: string; // ISO-4217 uppercase
  /** Basis points (e.g. 2000 = 20.00%). */
  taxRateBps: number;
  escrowVaultId: string;
}

export interface JurisdictionalRoutingPolicy {
  routes: readonly JurisdictionRouteRule[];
  /** ISO-3166 alpha-2 codes always rejected (sanctions / unsupported jurisdictions). */
  blockedCountries?: readonly string[];
  /** When true, unknown countries fail closed instead of using fallbackRoute. */
  strictJurisdiction?: boolean;
  fallbackRoute?: JurisdictionRouteRule;
}

export interface BillingCycleInput {
  subscriptionId: string;
  orgId: string;
  country: string;
  cadence: BillingCadence;
  /** Zero-based billing cycle sequence number. */
  cycleIndex: number;
  /** UTC unix ms anchor timestamp for cycle 0 start. */
  anchorTimestampMs: number;
  /** Base recurring charge in exact integer minor units (e.g. cents). */
  baseAmountMinor: bigint;
  /** Optional active fraction for proration (numerator/denominator in (0, 1]). */
  proration?: { activeDays: number; totalDays: number };
  traceId?: string;
}

export interface BillingCycleWindow {
  startMs: number;
  endMs: number;
  durationDays: number;
}

export interface RoutedBillingCycle {
  subscriptionId: string;
  orgId: string;
  cycleIndex: number;
  cadence: BillingCadence;
  country: string;
  window: BillingCycleWindow;
  route: JurisdictionRouteRule;
  subtotalMinor: bigint;
  taxMinor: bigint;
  totalMinor: bigint;
  usedFallback: boolean;
}

export type BillingCycleErrorCode =
  | 'INVALID_INPUT'
  | 'JURISDICTION_BLOCKED'
  | 'JURISDICTION_UNSUPPORTED';

export class BillingCycleError extends Error {
  readonly code: BillingCycleErrorCode;

  constructor(code: BillingCycleErrorCode, message: string) {
    super(message);
    this.name = 'BillingCycleError';
    this.code = code;
  }
}

export interface BillingCycleTelemetry {
  emit(event: string, fields: Record<string, unknown>): void;
  snapshot(): Readonly<Record<string, number>>;
}

export const DEFAULT_BLOCKED_COUNTRIES: readonly string[] = [
  'KP',
  'IR',
  'SY',
  'CU',
];

export const DEFAULT_JURISDICTION_ROUTES: readonly JurisdictionRouteRule[] = [
  {
    country: 'US',
    regionCluster: 'us-east',
    dataResidencyZone: 'US',
    settlementRail: 'ach',
    billingCurrency: 'USD',
    taxRateBps: 0,
    escrowVaultId: 'vault_us_ach_01',
  },
  {
    country: 'GB',
    regionCluster: 'uk-lon',
    dataResidencyZone: 'UK',
    settlementRail: 'faster_payments',
    billingCurrency: 'GBP',
    taxRateBps: 2000,
    escrowVaultId: 'vault_uk_fps_01',
  },
  {
    country: 'DE',
    regionCluster: 'eu-west',
    dataResidencyZone: 'EU',
    settlementRail: 'sepa',
    billingCurrency: 'EUR',
    taxRateBps: 1900,
    escrowVaultId: 'vault_eu_sepa_01',
  },
  {
    country: 'FR',
    regionCluster: 'eu-west',
    dataResidencyZone: 'EU',
    settlementRail: 'sepa',
    billingCurrency: 'EUR',
    taxRateBps: 2000,
    escrowVaultId: 'vault_eu_sepa_01',
  },
  {
    country: 'SG',
    regionCluster: 'apac-sg',
    dataResidencyZone: 'APAC',
    settlementRail: 'stellar_usdc',
    billingCurrency: 'USDC',
    taxRateBps: 900,
    escrowVaultId: 'vault_apac_usdc_01',
  },
  {
    country: 'NG',
    regionCluster: 'af-west',
    dataResidencyZone: 'AF',
    settlementRail: 'stellar_usdc',
    billingCurrency: 'USDC',
    taxRateBps: 750,
    escrowVaultId: 'vault_af_usdc_01',
  },
  {
    country: 'BR',
    regionCluster: 'latam-sp',
    dataResidencyZone: 'BR',
    settlementRail: 'pix',
    billingCurrency: 'BRL',
    taxRateBps: 0,
    escrowVaultId: 'vault_latam_pix_01',
  },
];

export const DEFAULT_ROUTING_POLICY: JurisdictionalRoutingPolicy = {
  routes: DEFAULT_JURISDICTION_ROUTES,
  blockedCountries: DEFAULT_BLOCKED_COUNTRIES,
  strictJurisdiction: false,
  fallbackRoute: {
    country: 'GLOBAL',
    regionCluster: 'us-east',
    dataResidencyZone: 'GLOBAL',
    settlementRail: 'stellar_usdc',
    billingCurrency: 'USDC',
    taxRateBps: 0,
    escrowVaultId: 'vault_global_usdc_01',
  },
};

const COUNTRY_CODE = /^[A-Z]{2}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CADENCE_MONTHS: Record<BillingCadence, number> = {
  monthly: 1,
  quarterly: 3,
  annual: 12,
};

export function createBillingCycleTelemetry(
  write: (line: string) => void = (line) => console.info(line),
): BillingCycleTelemetry {
  const counters = new Map<string, number>();
  return {
    emit(event, fields) {
      counters.set(event, (counters.get(event) ?? 0) + 1);
      try {
        write(
          JSON.stringify({
            service: 'billing-cycle-router',
            event,
            ...fields,
          }),
        );
      } catch {
        // Telemetry must never break billing calculations.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

function addMonthsUtcClamped(anchorMs: number, monthsToAdd: number): number {
  const anchor = new Date(anchorMs);
  const year = anchor.getUTCFullYear();
  const month = anchor.getUTCMonth();
  const day = anchor.getUTCDate();
  const hours = anchor.getUTCHours();
  const minutes = anchor.getUTCMinutes();
  const seconds = anchor.getUTCSeconds();
  const ms = anchor.getUTCMilliseconds();

  const totalMonths = year * 12 + month + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(
    Date.UTC(targetYear, targetMonth + 1, 0),
  ).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);

  return Date.UTC(
    targetYear,
    targetMonth,
    clampedDay,
    hours,
    minutes,
    seconds,
    ms,
  );
}

export function computeBillingCycleWindow(
  anchorTimestampMs: number,
  cadence: BillingCadence,
  cycleIndex: number,
): BillingCycleWindow {
  if (!Number.isFinite(anchorTimestampMs) || anchorTimestampMs <= 0) {
    throw new BillingCycleError(
      'INVALID_INPUT',
      'anchorTimestampMs must be a positive unix ms timestamp',
    );
  }
  if (!(cadence in CADENCE_MONTHS)) {
    throw new BillingCycleError(
      'INVALID_INPUT',
      `unsupported billing cadence: ${String(cadence)}`,
    );
  }
  if (!Number.isInteger(cycleIndex) || cycleIndex < 0) {
    throw new BillingCycleError(
      'INVALID_INPUT',
      'cycleIndex must be a non-negative integer',
    );
  }

  const monthsPerCycle = CADENCE_MONTHS[cadence];
  const startMs = addMonthsUtcClamped(
    anchorTimestampMs,
    cycleIndex * monthsPerCycle,
  );
  const endMs = addMonthsUtcClamped(
    anchorTimestampMs,
    (cycleIndex + 1) * monthsPerCycle,
  );
  const durationDays = Math.round((endMs - startMs) / 86_400_000);
  return { startMs, endMs, durationDays };
}

/** Exact half-up integer rounding for bigint proration. */
export function prorateMinorUnits(
  amountMinor: bigint,
  activeDays: number,
  totalDays: number,
): bigint {
  if (amountMinor < 0n) {
    throw new BillingCycleError(
      'INVALID_INPUT',
      'amountMinor must be non-negative',
    );
  }
  if (
    !Number.isInteger(activeDays) ||
    !Number.isInteger(totalDays) ||
    totalDays <= 0 ||
    activeDays < 0 ||
    activeDays > totalDays
  ) {
    throw new BillingCycleError(
      'INVALID_INPUT',
      'proration requires 0 <= activeDays <= totalDays with totalDays > 0',
    );
  }
  const num = amountMinor * BigInt(activeDays);
  const den = BigInt(totalDays);
  return (num + den / 2n) / den;
}

export function computeTaxMinor(subtotalMinor: bigint, taxRateBps: number): bigint {
  if (!Number.isInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10_000) {
    throw new BillingCycleError(
      'INVALID_INPUT',
      'taxRateBps must be an integer between 0 and 10000',
    );
  }
  return (subtotalMinor * BigInt(taxRateBps) + 5_000n) / 10_000n;
}

export function routeBillingCycle(
  input: BillingCycleInput,
  policy: JurisdictionalRoutingPolicy = DEFAULT_ROUTING_POLICY,
  telemetry: BillingCycleTelemetry = createBillingCycleTelemetry(),
): RoutedBillingCycle {
  if (!SAFE_ID.test(input.subscriptionId)) {
    throw new BillingCycleError('INVALID_INPUT', 'subscriptionId is invalid');
  }
  if (!SAFE_ID.test(input.orgId)) {
    throw new BillingCycleError('INVALID_INPUT', 'orgId is invalid');
  }
  if (typeof input.baseAmountMinor !== 'bigint' || input.baseAmountMinor <= 0n) {
    throw new BillingCycleError(
      'INVALID_INPUT',
      'baseAmountMinor must be a positive bigint',
    );
  }

  const country = String(input.country ?? '')
    .trim()
    .toUpperCase();
  if (!COUNTRY_CODE.test(country)) {
    throw new BillingCycleError(
      'INVALID_INPUT',
      'country must be a 2-letter ISO-3166 alpha-2 code',
    );
  }

  const blocked = new Set(
    (policy.blockedCountries ?? DEFAULT_BLOCKED_COUNTRIES).map((c) =>
      c.toUpperCase(),
    ),
  );
  if (blocked.has(country)) {
    telemetry.emit('billing_cycle.jurisdiction_blocked', {
      subscriptionId: input.subscriptionId,
      orgId: input.orgId,
      country,
      traceId: input.traceId,
    });
    throw new BillingCycleError(
      'JURISDICTION_BLOCKED',
      `jurisdiction ${country} is blocked by compliance policy`,
    );
  }

  const directRoute = policy.routes.find(
    (r) => r.country.toUpperCase() === country,
  );
  let route: JurisdictionRouteRule;
  let usedFallback = false;

  if (directRoute) {
    route = directRoute;
  } else if (!policy.strictJurisdiction && policy.fallbackRoute) {
    route = policy.fallbackRoute;
    usedFallback = true;
  } else {
    telemetry.emit('billing_cycle.jurisdiction_unsupported', {
      subscriptionId: input.subscriptionId,
      orgId: input.orgId,
      country,
      traceId: input.traceId,
    });
    throw new BillingCycleError(
      'JURISDICTION_UNSUPPORTED',
      `no jurisdictional route configured for ${country}`,
    );
  }

  const window = computeBillingCycleWindow(
    input.anchorTimestampMs,
    input.cadence,
    input.cycleIndex,
  );
  const subtotalMinor = input.proration
    ? prorateMinorUnits(
        input.baseAmountMinor,
        input.proration.activeDays,
        input.proration.totalDays,
      )
    : input.baseAmountMinor;
  const taxMinor = computeTaxMinor(subtotalMinor, route.taxRateBps);
  const totalMinor = subtotalMinor + taxMinor;

  telemetry.emit('billing_cycle.routed', {
    subscriptionId: input.subscriptionId,
    orgId: input.orgId,
    cycleIndex: input.cycleIndex,
    country,
    regionCluster: route.regionCluster,
    settlementRail: route.settlementRail,
    billingCurrency: route.billingCurrency,
    usedFallback,
    totalMinor: totalMinor.toString(),
    traceId: input.traceId,
  });

  return {
    subscriptionId: input.subscriptionId,
    orgId: input.orgId,
    cycleIndex: input.cycleIndex,
    cadence: input.cadence,
    country,
    window,
    route,
    subtotalMinor,
    taxMinor,
    totalMinor,
    usedFallback,
  };
}
