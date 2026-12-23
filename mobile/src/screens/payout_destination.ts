/**
 * Mobile payout destination screen controller with per-region routing (#1729).
 *
 * Drives the mobile beneficiary setup flow:
 * 1. `selectCountry(country)` resolves the region, available rails, currencies,
 *    and required form fields (or surfaces a clean blocked/unsupported banner).
 * 2. `submit(input)` validates and routes via `PayoutRegionRouter`, appends
 *    only masked destination summaries to screen state (never retaining raw
 *    IBAN/account numbers), and emits `mobile_payout_destination.*` events.
 */
import {
  PayoutDestinationError,
  PayoutRegionRouter,
  type PayoutDestinationInput,
  type PayoutRegion,
  type RegionalCorridor,
  type RoutedPayoutDestination,
} from '../../../packages/payment-types/payout_destination/index.js';

export interface PayoutDestinationScreenState {
  selectedCountry: string | null;
  region: PayoutRegion | null;
  availableCorridors: readonly RegionalCorridor[];
  savedDestinations: RoutedPayoutDestination[];
  lastError: { code: string; message: string; field?: string } | null;
}

export class PayoutDestinationScreenController {
  private readonly router: PayoutRegionRouter;
  private readonly onEvent?: (event: string, fields: Record<string, unknown>) => void;
  private state: PayoutDestinationScreenState = {
    selectedCountry: null,
    region: null,
    availableCorridors: [],
    savedDestinations: [],
    lastError: null,
  };

  constructor(options: {
    router?: PayoutRegionRouter;
    onEvent?: (event: string, fields: Record<string, unknown>) => void;
  } = {}) {
    this.router = options.router ?? new PayoutRegionRouter();
    this.onEvent = options.onEvent;
  }

  getState(): PayoutDestinationScreenState {
    return {
      ...this.state,
      availableCorridors: [...this.state.availableCorridors],
      savedDestinations: this.state.savedDestinations.map((d) => ({
        ...d,
        complianceRequirements: [...d.complianceRequirements],
      })),
      lastError: this.state.lastError ? { ...this.state.lastError } : null,
    };
  }

  selectCountry(country: string): PayoutDestinationScreenState {
    try {
      const resolved = this.router.resolveRegion(country);
      this.state = {
        ...this.state,
        selectedCountry: resolved.country,
        region: resolved.region,
        availableCorridors: resolved.corridors,
        lastError: null,
      };
      this.onEvent?.('mobile_payout_destination.region_selected', {
        country: resolved.country,
        region: resolved.region,
        rails: resolved.corridors.map((c) => c.rail),
      });
    } catch (error) {
      if (error instanceof PayoutDestinationError) {
        this.state = {
          ...this.state,
          selectedCountry: country.trim().toUpperCase(),
          region: null,
          availableCorridors: [],
          lastError: {
            code: error.code,
            message: error.message,
            ...(error.field ? { field: error.field } : {}),
          },
        };
        this.onEvent?.('mobile_payout_destination.region_error', { code: error.code });
      } else {
        throw error;
      }
    }
    return this.getState();
  }

  submit(input: PayoutDestinationInput): { ok: true; destination: RoutedPayoutDestination } | { ok: false; error: { code: string; message: string; field?: string } } {
    try {
      const routed = this.router.routeDestination(input);
      this.state = {
        ...this.state,
        savedDestinations: [...this.state.savedDestinations, routed],
        lastError: null,
      };
      this.onEvent?.('mobile_payout_destination.saved', {
        destinationId: routed.destinationId,
        region: routed.region,
        rail: routed.rail,
        last4: routed.last4,
      });
      return { ok: true, destination: routed };
    } catch (error) {
      if (error instanceof PayoutDestinationError) {
        const errObj = {
          code: error.code,
          message: error.message,
          ...(error.field ? { field: error.field } : {}),
        };
        this.state = { ...this.state, lastError: errObj };
        this.onEvent?.('mobile_payout_destination.validation_failed', {
          code: error.code,
          field: error.field,
        });
        return { ok: false, error: errObj };
      }
      throw error;
    }
  }
}
