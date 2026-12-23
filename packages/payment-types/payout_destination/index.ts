/**
 * Payout destination validation and per-region routing (#1729).
 *
 * Resolves beneficiary countries to supported regional payout corridors
 * (`US`, `UK`, `EEA`, `SG`, `LATAM`, `AFRICA`), validates destination fields
 * per rail, masks sensitive bank/account details in returned models and
 * telemetry, and fails closed on blocked or unmapped regions.
 */

export type PayoutRegion = 'US' | 'UK' | 'EEA' | 'SG' | 'LATAM' | 'AFRICA';

export type PayoutRail =
  | 'bank_ach'
  | 'bank_sepa'
  | 'bank_fps'
  | 'stellar_wallet'
  | 'mobile_money';

export interface RegionalCorridor {
  region: PayoutRegion;
  rail: PayoutRail;
  currencies: readonly string[];
  requiredFields: readonly string[];
  minAmountMinor: number;
  maxAmountMinor: number;
  estimatedSettlementSeconds: number;
  complianceRequirements: readonly string[];
}

export interface PayoutDestinationInput {
  destinationId: string;
  tenantId: string;
  beneficiaryId: string;
  country: string;
  currency: string;
  preferredRail?: PayoutRail;
  accountHolderName?: string;
  routingNumber?: string;
  accountNumber?: string;
  sortCode?: string;
  iban?: string;
  stellarPublicKey?: string;
  phoneNumber?: string;
}

export interface RoutedPayoutDestination {
  destinationId: string;
  tenantId: string;
  beneficiaryId: string;
  country: string;
  region: PayoutRegion;
  rail: PayoutRail;
  currency: string;
  maskedDisplay: string;
  last4: string;
  estimatedSettlementSeconds: number;
  minAmountMinor: number;
  maxAmountMinor: number;
  complianceRequirements: string[];
}

export type PayoutDestinationErrorCode =
  | 'INVALID_INPUT'
  | 'REGION_BLOCKED'
  | 'UNSUPPORTED_REGION'
  | 'UNSUPPORTED_RAIL'
  | 'UNSUPPORTED_CURRENCY'
  | 'SECRET_KEY_REJECTED';

export const PAYOUT_DESTINATION_HTTP_STATUS: Record<PayoutDestinationErrorCode, number> = {
  INVALID_INPUT: 422,
  REGION_BLOCKED: 403,
  UNSUPPORTED_REGION: 422,
  UNSUPPORTED_RAIL: 422,
  UNSUPPORTED_CURRENCY: 422,
  SECRET_KEY_REJECTED: 422,
};

export class PayoutDestinationError extends Error {
  readonly code: PayoutDestinationErrorCode;
  readonly status: number;
  readonly field?: string;

  constructor(code: PayoutDestinationErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'PayoutDestinationError';
    this.code = code;
    this.status = PAYOUT_DESTINATION_HTTP_STATUS[code];
    if (field) this.field = field;
  }
}

export interface PayoutDestinationEvents {
  emit(event: string, fields: Record<string, unknown>): void;
  snapshot(): Readonly<Record<string, number>>;
}

export function createPayoutDestinationEvents(
  write: (line: string) => void = (line) => console.info(line),
): PayoutDestinationEvents {
  const counters = new Map<string, number>();
  return {
    emit(event, fields) {
      counters.set(event, (counters.get(event) ?? 0) + 1);
      try {
        write(JSON.stringify({ service: 'payout-destination', event, ...fields }));
      } catch {
        // Telemetry failures must never disrupt payout destination routing.
      }
    },
    snapshot: () => Object.fromEntries(counters),
  };
}

export const BLOCKED_PAYOUT_COUNTRIES: ReadonlySet<string> = new Set(['CU', 'IR', 'KP', 'SY']);

const COUNTRY_TO_REGION: Readonly<Record<string, PayoutRegion>> = {
  US: 'US',
  GB: 'UK',
  UK: 'UK',
  DE: 'EEA',
  FR: 'EEA',
  NL: 'EEA',
  ES: 'EEA',
  IT: 'EEA',
  IE: 'EEA',
  PT: 'EEA',
  SE: 'EEA',
  PL: 'EEA',
  SG: 'SG',
  BR: 'LATAM',
  MX: 'LATAM',
  CO: 'LATAM',
  AR: 'LATAM',
  KE: 'AFRICA',
  NG: 'AFRICA',
  GH: 'AFRICA',
  ZA: 'AFRICA',
};

export const REGIONAL_CORRIDORS: Readonly<Record<PayoutRegion, readonly RegionalCorridor[]>> = {
  US: [
    {
      region: 'US',
      rail: 'bank_ach',
      currencies: ['USD'],
      requiredFields: ['accountHolderName', 'routingNumber', 'accountNumber'],
      minAmountMinor: 100,
      maxAmountMinor: 2_500_000,
      estimatedSettlementSeconds: 86_400,
      complianceRequirements: ['nacha', 'ofac_screening'],
    },
    {
      region: 'US',
      rail: 'stellar_wallet',
      currencies: ['USDC'],
      requiredFields: ['stellarPublicKey'],
      minAmountMinor: 100,
      maxAmountMinor: 1_000_000,
      estimatedSettlementSeconds: 10,
      complianceRequirements: ['travel_rule', 'ofac_screening'],
    },
  ],
  UK: [
    {
      region: 'UK',
      rail: 'bank_fps',
      currencies: ['GBP'],
      requiredFields: ['accountHolderName', 'sortCode', 'accountNumber'],
      minAmountMinor: 100,
      maxAmountMinor: 1_000_000,
      estimatedSettlementSeconds: 60,
      complianceRequirements: ['fca_psr', 'cop_check'],
    },
    {
      region: 'UK',
      rail: 'stellar_wallet',
      currencies: ['USDC'],
      requiredFields: ['stellarPublicKey'],
      minAmountMinor: 100,
      maxAmountMinor: 1_000_000,
      estimatedSettlementSeconds: 10,
      complianceRequirements: ['fca_travel_rule'],
    },
  ],
  EEA: [
    {
      region: 'EEA',
      rail: 'bank_sepa',
      currencies: ['EUR'],
      requiredFields: ['accountHolderName', 'iban'],
      minAmountMinor: 100,
      maxAmountMinor: 5_000_000,
      estimatedSettlementSeconds: 30,
      complianceRequirements: ['psd2', 'sepa_instant_vop'],
    },
    {
      region: 'EEA',
      rail: 'stellar_wallet',
      currencies: ['USDC', 'EURC'],
      requiredFields: ['stellarPublicKey'],
      minAmountMinor: 100,
      maxAmountMinor: 2_000_000,
      estimatedSettlementSeconds: 10,
      complianceRequirements: ['mica_travel_rule'],
    },
  ],
  SG: [
    {
      region: 'SG',
      rail: 'stellar_wallet',
      currencies: ['USDC', 'SGD'],
      requiredFields: ['stellarPublicKey'],
      minAmountMinor: 100,
      maxAmountMinor: 2_000_000,
      estimatedSettlementSeconds: 10,
      complianceRequirements: ['mas_psa'],
    },
  ],
  LATAM: [
    {
      region: 'LATAM',
      rail: 'stellar_wallet',
      currencies: ['USDC'],
      requiredFields: ['stellarPublicKey'],
      minAmountMinor: 100,
      maxAmountMinor: 1_500_000,
      estimatedSettlementSeconds: 10,
      complianceRequirements: ['local_fx_disclosure'],
    },
  ],
  AFRICA: [
    {
      region: 'AFRICA',
      rail: 'mobile_money',
      currencies: ['KES', 'NGN', 'GHS', 'ZAR'],
      requiredFields: ['accountHolderName', 'phoneNumber'],
      minAmountMinor: 100,
      maxAmountMinor: 500_000,
      estimatedSettlementSeconds: 120,
      complianceRequirements: ['mobile_kyc_match'],
    },
    {
      region: 'AFRICA',
      rail: 'stellar_wallet',
      currencies: ['USDC'],
      requiredFields: ['stellarPublicKey'],
      minAmountMinor: 100,
      maxAmountMinor: 1_000_000,
      estimatedSettlementSeconds: 10,
      complianceRequirements: ['sanctions_screening'],
    },
  ],
};

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ROUTING_9 = /^\d{9}$/;
const ACCOUNT_4_17 = /^\d{4,17}$/;
const SORT_CODE_6 = /^\d{6}$/;
const IBAN_RE = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;
const STELLAR_PUB = /^G[A-Z2-7]{55}$/;
const STELLAR_SEC = /^S[A-Z2-7]{55}$/;
const E164_PHONE = /^\+[1-9]\d{7,14}$/;

export function normalizePayoutCountry(raw: string): string {
  const upper = raw.trim().toUpperCase();
  if (upper === 'UK') return 'GB';
  return upper;
}

export class PayoutRegionRouter {
  readonly events: PayoutDestinationEvents;

  constructor(options: { events?: PayoutDestinationEvents } = {}) {
    this.events = options.events ?? createPayoutDestinationEvents(() => {});
  }

  resolveRegion(rawCountry: string): { country: string; region: PayoutRegion; corridors: readonly RegionalCorridor[] } {
    const country = normalizePayoutCountry(rawCountry);
    if (!/^[A-Z]{2}$/.test(country)) {
      throw new PayoutDestinationError('INVALID_INPUT', 'country must be an ISO-3166 alpha-2 code', 'country');
    }
    if (BLOCKED_PAYOUT_COUNTRIES.has(country)) {
      this.events.emit('payout_destination.region_blocked', { country });
      throw new PayoutDestinationError(
        'REGION_BLOCKED',
        `payouts to country ${country} are prohibited`,
        'country',
      );
    }
    const region = COUNTRY_TO_REGION[country];
    if (!region) {
      this.events.emit('payout_destination.region_unsupported', { country });
      throw new PayoutDestinationError(
        'UNSUPPORTED_REGION',
        `no payout region configured for country ${country}`,
        'country',
      );
    }
    return { country, region, corridors: REGIONAL_CORRIDORS[region] };
  }

  routeDestination(input: PayoutDestinationInput): RoutedPayoutDestination {
    if (!SAFE_ID.test(input.destinationId) || !SAFE_ID.test(input.tenantId) || !SAFE_ID.test(input.beneficiaryId)) {
      throw new PayoutDestinationError(
        'INVALID_INPUT',
        'destinationId, tenantId, and beneficiaryId must be valid identifiers',
      );
    }

    const { country, region, corridors } = this.resolveRegion(input.country);
    const currency = input.currency.trim().toUpperCase();

    let corridor: RegionalCorridor | undefined;
    if (input.preferredRail) {
      corridor = corridors.find((c) => c.rail === input.preferredRail);
      if (!corridor) {
        this.events.emit('payout_destination.rail_rejected', { region, rail: input.preferredRail });
        throw new PayoutDestinationError(
          'UNSUPPORTED_RAIL',
          `rail ${input.preferredRail} is not available in region ${region}`,
          'preferredRail',
        );
      }
      if (!corridor.currencies.includes(currency)) {
        throw new PayoutDestinationError(
          'UNSUPPORTED_CURRENCY',
          `currency ${currency} is not supported on ${corridor.rail} in ${region}`,
          'currency',
        );
      }
    } else {
      corridor = corridors.find((c) => c.currencies.includes(currency));
      if (!corridor) {
        throw new PayoutDestinationError(
          'UNSUPPORTED_CURRENCY',
          `currency ${currency} is not supported in region ${region}`,
          'currency',
        );
      }
    }

    const { maskedDisplay, last4 } = this.validateAndMaskForRail(corridor.rail, input);

    this.events.emit('payout_destination.routed', {
      tenantId: input.tenantId,
      destinationId: input.destinationId,
      country,
      region,
      rail: corridor.rail,
      currency,
      last4,
    });

    return {
      destinationId: input.destinationId,
      tenantId: input.tenantId,
      beneficiaryId: input.beneficiaryId,
      country,
      region,
      rail: corridor.rail,
      currency,
      maskedDisplay,
      last4,
      estimatedSettlementSeconds: corridor.estimatedSettlementSeconds,
      minAmountMinor: corridor.minAmountMinor,
      maxAmountMinor: corridor.maxAmountMinor,
      complianceRequirements: [...corridor.complianceRequirements],
    };
  }

  private validateAndMaskForRail(
    rail: PayoutRail,
    input: PayoutDestinationInput,
  ): { maskedDisplay: string; last4: string } {
    if (rail === 'bank_ach') {
      if (!input.accountHolderName?.trim()) {
        throw new PayoutDestinationError('INVALID_INPUT', 'accountHolderName is required', 'accountHolderName');
      }
      const routing = (input.routingNumber ?? '').replace(/\s+/g, '');
      const account = (input.accountNumber ?? '').replace(/\s+/g, '');
      if (!ROUTING_9.test(routing)) {
        throw new PayoutDestinationError('INVALID_INPUT', 'routingNumber must be 9 digits', 'routingNumber');
      }
      if (!ACCOUNT_4_17.test(account)) {
        throw new PayoutDestinationError('INVALID_INPUT', 'accountNumber must be 4-17 digits', 'accountNumber');
      }
      const last4 = account.slice(-4);
      return { maskedDisplay: `ACH ****${last4}`, last4 };
    }

    if (rail === 'bank_fps') {
      if (!input.accountHolderName?.trim()) {
        throw new PayoutDestinationError('INVALID_INPUT', 'accountHolderName is required', 'accountHolderName');
      }
      const sortCode = (input.sortCode ?? '').replace(/[-\s]/g, '');
      const account = (input.accountNumber ?? '').replace(/\s+/g, '');
      if (!SORT_CODE_6.test(sortCode)) {
        throw new PayoutDestinationError('INVALID_INPUT', 'sortCode must be 6 digits', 'sortCode');
      }
      if (!/^\d{8}$/.test(account)) {
        throw new PayoutDestinationError('INVALID_INPUT', 'UK accountNumber must be 8 digits', 'accountNumber');
      }
      const last4 = account.slice(-4);
      return { maskedDisplay: `FPS ****${last4}`, last4 };
    }

    if (rail === 'bank_sepa') {
      if (!input.accountHolderName?.trim()) {
        throw new PayoutDestinationError('INVALID_INPUT', 'accountHolderName is required', 'accountHolderName');
      }
      const iban = (input.iban ?? '').replace(/\s+/g, '').toUpperCase();
      if (!IBAN_RE.test(iban)) {
        throw new PayoutDestinationError('INVALID_INPUT', 'valid IBAN is required for SEPA payouts', 'iban');
      }
      const last4 = iban.slice(-4);
      return { maskedDisplay: `SEPA ${iban.slice(0, 4)}****${last4}`, last4 };
    }

    if (rail === 'stellar_wallet') {
      const key = (input.stellarPublicKey ?? '').trim();
      if (STELLAR_SEC.test(key)) {
        throw new PayoutDestinationError(
          'SECRET_KEY_REJECTED',
          'Stellar secret seeds (S...) are strictly forbidden; provide a G... public key',
          'stellarPublicKey',
        );
      }
      if (!STELLAR_PUB.test(key)) {
        throw new PayoutDestinationError(
          'INVALID_INPUT',
          'stellarPublicKey must be a 56-character G... address',
          'stellarPublicKey',
        );
      }
      const last4 = key.slice(-4);
      return { maskedDisplay: `Stellar ${key.slice(0, 6)}...${last4}`, last4 };
    }

    // mobile_money
    if (!input.accountHolderName?.trim()) {
      throw new PayoutDestinationError('INVALID_INPUT', 'accountHolderName is required', 'accountHolderName');
    }
    const phone = (input.phoneNumber ?? '').replace(/[\s()-]/g, '');
    if (!E164_PHONE.test(phone)) {
      throw new PayoutDestinationError('INVALID_INPUT', 'phoneNumber must be E.164 format (+...)', 'phoneNumber');
    }
    const last4 = phone.slice(-4);
    return { maskedDisplay: `Mobile Money ****${last4}`, last4 };
  }
}
