/**
 * Launch merchant onboarding with jurisdictional routing (#1743).
 *
 * The backend half of `contracts/receipt_chain/merchant_onboarding`: it loads
 * the signing key ring and the published, signed routing table from env, fails
 * closed when either is missing or does not verify, resolves every onboarding
 * application to its jurisdictional route (KYB provider, reviewer queue,
 * payout rail, mandatory documents) and appends one hash-chained routing
 * receipt per accepted application behind a `MerchantOnboardingRouteReceiptStore`.
 * Retrying the same application replays the stored receipt instead of appending
 * a second one, so a network retry never launches a merchant twice in the audit
 * trail.
 *
 * Every outcome emits one `merchant_onboarding_routing.*` event and updates
 * `MerchantOnboardingRoutingMetrics`; route contents are logged, secrets never
 * are. See `contracts/receipt_chain/merchant_onboarding/RUNBOOK.md` for key
 * rotation and alerting.
 */
import {
  MerchantOnboardingRoutingError,
  appendMerchantOnboardingRouteReceipt,
  parseMerchantOnboardingRoutingKeyRing,
  resolveMerchantOnboardingRoute,
  verifyMerchantOnboardingRoutingTable,
  verifyMerchantOnboardingRouteReceiptChain,
  type MerchantOnboardingRouteDecision,
  type MerchantOnboardingRouteReceipt,
  type MerchantOnboardingRouteReceiptInput,
  type MerchantOnboardingRoutingKeyEnv,
  type MerchantOnboardingRoutingKeyRing,
  type VerifiedMerchantOnboardingRoutingTable,
} from '../../../contracts/receipt_chain/merchant_onboarding/index.js';
export interface MerchantOnboardingRoutingEnv extends MerchantOnboardingRoutingKeyEnv {
  /** JSON of the signed routing table merchants are launched against. */
  MERCHANT_ONBOARDING_ROUTING_TABLE?: string;
}
export interface MerchantOnboardingRoutingApplication {
  readonly applicationId: string;
  readonly tenantId: string;
  readonly merchantId: string;
  readonly countryCode: string;
  readonly subdivisionCode?: string;
  readonly settlementCurrency: string;
  readonly projectedMonthlyVolumeUsd: number;
}
export type MerchantOnboardingRouteOutcomeCode =
  | 'ROUTE_RESOLVED'
  | 'ROUTE_RESOLVED_MANUAL_REVIEW'
  | 'ROUTING_TABLE_REJECTED'
  | 'JURISDICTION_UNMAPPED'
  | 'SETTLEMENT_CURRENCY_UNSUPPORTED'
  | 'INVALID_APPLICATION';
export interface MerchantOnboardingRouteApplicationResult {
  readonly status: number;
  readonly code: MerchantOnboardingRouteOutcomeCode;
  readonly replayed: boolean;
  readonly route?: MerchantOnboardingRouteDecision;
  readonly receipt?: MerchantOnboardingRouteReceipt;
  readonly error?: string;
  readonly details?: readonly string[];
}
export type MerchantOnboardingRoutingEvent =
  | { type: 'merchant_onboarding_routing.table_verified'; version: number; kid: string; retiringKey: boolean }
  | { type: 'merchant_onboarding_routing.table_rejected'; code: string }
  | {
      type: 'merchant_onboarding_routing.routed';
      applicationId: string;
      tenantId: string;
      merchantId: string;
      jurisdiction: string;
      tableVersion: number;
      manualReview: boolean;
      receiptHead: string;
    }
  | { type: 'merchant_onboarding_routing.receipt_replayed'; applicationId: string; receiptHead: string }
  | {
      type: 'merchant_onboarding_routing.rejected';
      applicationId?: string;
      code: MerchantOnboardingRouteOutcomeCode;
      reason: string;
    };
export type MerchantOnboardingRoutingEventSink = (event: MerchantOnboardingRoutingEvent) => void;
export interface MerchantOnboardingRoutingMetrics {
  applicationsRouted: number;
  manualReviewsQueued: number;
  applicationsRejected: number;
  tablesRejected: number;
  retiringKeyUses: number;
  receiptsAppended: number;
  receiptsReplayed: number;
}
export function createMerchantOnboardingRoutingMetrics(): MerchantOnboardingRoutingMetrics {
  return {
    applicationsRouted: 0,
    manualReviewsQueued: 0,
    applicationsRejected: 0,
    tablesRejected: 0,
    retiringKeyUses: 0,
    receiptsAppended: 0,
    receiptsReplayed: 0,
  };
}
/** Persistence boundary for routing receipts: append-only, replay-aware. */
export interface MerchantOnboardingRouteReceiptStore {
  listReceipts(): Promise<readonly MerchantOnboardingRouteReceipt[]>;
  findReceipt(receiptId: string): Promise<MerchantOnboardingRouteReceipt | undefined>;
  appendReceipt(receipt: MerchantOnboardingRouteReceipt): Promise<void>;
}
export class InMemoryMerchantOnboardingRouteReceiptStore implements MerchantOnboardingRouteReceiptStore {
  private readonly receipts: MerchantOnboardingRouteReceipt[] = [];
  async listReceipts(): Promise<readonly MerchantOnboardingRouteReceipt[]> {
    return this.receipts.map((receipt) => ({ ...receipt }));
  }
  async findReceipt(receiptId: string): Promise<MerchantOnboardingRouteReceipt | undefined> {
    const found = this.receipts.find((receipt) => receipt.receiptId === receiptId);
    return found ? { ...found } : undefined;
  }
  async appendReceipt(receipt: MerchantOnboardingRouteReceipt): Promise<void> {
    this.receipts.push({ ...receipt });
  }
}
export interface MerchantOnboardingRoutingServiceOptions {
  readonly env: MerchantOnboardingRoutingEnv;
  readonly store?: MerchantOnboardingRouteReceiptStore;
  readonly now?: () => number;
  readonly onEvent?: MerchantOnboardingRoutingEventSink;
  readonly metrics?: MerchantOnboardingRoutingMetrics;
}
const COUNTRY = /^[A-Z]{2}$/;
const SUBDIVISION = /^[A-Z0-9]{1,3}$/;
const CURRENCY = /^[A-Z]{3}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
interface ValidatedApplication {
  applicationId: string;
  tenantId: string;
  merchantId: string;
  countryCode: string;
  subdivisionCode?: string;
  settlementCurrency: string;
  projectedMonthlyVolumeUsd: number;
}
function emit(sink: MerchantOnboardingRoutingEventSink | undefined, event: MerchantOnboardingRoutingEvent): void {
  try {
    sink?.(event);
  } catch {
    // Observability must never break a launch decision.
  }
}
function normalizeUpper(value: string): string {
  return value.trim().toUpperCase();
}
export class MerchantOnboardingJurisdictionRouter {
  private readonly rawSignedTable: unknown;
  private readonly store: MerchantOnboardingRouteReceiptStore;
  private readonly now: () => number;
  private readonly onEvent?: MerchantOnboardingRoutingEventSink;
  private readonly metrics?: MerchantOnboardingRoutingMetrics;
  private readonly env: MerchantOnboardingRoutingEnv;
  private resolvedKeyRing?: MerchantOnboardingRoutingKeyRing;
  private appliedTableVersion = 0;
  private tableVerifiedOnce = false;
  constructor(options: MerchantOnboardingRoutingServiceOptions) {
    this.env = options.env;
    this.rawSignedTable = options.env.MERCHANT_ONBOARDING_ROUTING_TABLE;
    this.store = options.store ?? new InMemoryMerchantOnboardingRouteReceiptStore();
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.onEvent = options.onEvent;
    this.metrics = options.metrics;
  }
  /** Parsing the ring is async, so it resolves lazily and only once. */
  private async keyRing(): Promise<MerchantOnboardingRoutingKeyRing> {
    this.resolvedKeyRing ??= await parseMerchantOnboardingRoutingKeyRing(this.env);
    return this.resolvedKeyRing;
  }
  private validateApplication(application: MerchantOnboardingRoutingApplication): ValidatedApplication | string[] {
    const errors: string[] = [];
    for (const field of ['applicationId', 'tenantId', 'merchantId'] as const) {
      const value = application?.[field];
      if (typeof value !== 'string' || !ID.test(value)) errors.push(`${field} is invalid`);
    }
    const countryCode = typeof application?.countryCode === 'string' ? normalizeUpper(application.countryCode) : '';
    if (!COUNTRY.test(countryCode)) errors.push('countryCode must be a 2-letter ISO code');
    let subdivisionCode: string | undefined;
    if (application?.subdivisionCode !== undefined) {
      subdivisionCode = typeof application.subdivisionCode === 'string' ? normalizeUpper(application.subdivisionCode) : '';
      if (!SUBDIVISION.test(subdivisionCode)) errors.push('subdivisionCode must be 1-3 letters or digits');
    }
    const settlementCurrency =
      typeof application?.settlementCurrency === 'string' ? normalizeUpper(application.settlementCurrency) : '';
    if (!CURRENCY.test(settlementCurrency)) errors.push('settlementCurrency must be a 3-letter code');
    const volume = application?.projectedMonthlyVolumeUsd;
    if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0) {
      errors.push('projectedMonthlyVolumeUsd must be a non-negative finite number');
    }
    if (errors.length > 0) return errors;
    return {
      applicationId: application.applicationId,
      tenantId: application.tenantId,
      merchantId: application.merchantId,
      countryCode,
      ...(subdivisionCode === undefined ? {} : { subdivisionCode }),
      settlementCurrency,
      projectedMonthlyVolumeUsd: volume,
    };
  }
  private reject(
    applicationId: string | undefined,
    code: MerchantOnboardingRouteOutcomeCode,
    status: number,
    error: string,
    details: readonly string[],
  ): MerchantOnboardingRouteApplicationResult {
    if (this.metrics) this.metrics.applicationsRejected += 1;
    emit(this.onEvent, {
      type: 'merchant_onboarding_routing.rejected',
      applicationId,
      code,
      reason: details.join(': '),
    });
    return { status, code, replayed: false, error, details };
  }
  /** Verify the published table; a rejected table fails closed for every launch. */
  private async verifiedTable(): Promise<
    { ok: true; verified: VerifiedMerchantOnboardingRoutingTable } | { ok: false; code: string; message: string }
  > {
    if (typeof this.rawSignedTable !== 'string' || this.rawSignedTable.trim().length === 0) {
      return { ok: false, code: 'MALFORMED', message: 'MERCHANT_ONBOARDING_ROUTING_TABLE is required to route a launch' };
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(this.rawSignedTable);
    } catch {
      return { ok: false, code: 'MALFORMED', message: 'MERCHANT_ONBOARDING_ROUTING_TABLE is not valid JSON' };
    }
    try {
      const verified = await verifyMerchantOnboardingRoutingTable(parsedJson, await this.keyRing(), {
        nowSeconds: this.now(),
        minVersion: this.appliedTableVersion > 0 ? this.appliedTableVersion : undefined,
      });
      this.appliedTableVersion = Math.max(this.appliedTableVersion, verified.table.version);
      if (verified.signedWithRetiringKey && this.metrics) this.metrics.retiringKeyUses += 1;
      if (!this.tableVerifiedOnce) {
        this.tableVerifiedOnce = true;
        emit(this.onEvent, {
          type: 'merchant_onboarding_routing.table_verified',
          version: verified.table.version,
          kid: verified.kid,
          retiringKey: verified.signedWithRetiringKey,
        });
      }
      return { ok: true, verified };
    } catch (error) {
      if (!(error instanceof MerchantOnboardingRoutingError)) throw error;
      return { ok: false, code: error.code, message: error.message };
    }
  }
  async routeApplication(
    application: MerchantOnboardingRoutingApplication,
  ): Promise<MerchantOnboardingRouteApplicationResult> {
    const validated = this.validateApplication(application);
    if (Array.isArray(validated)) {
      return this.reject(
        application?.applicationId,
        'INVALID_APPLICATION',
        400,
        'Merchant onboarding application failed validation',
        validated,
      );
    }
    const table = await this.verifiedTable();
    if (!table.ok) {
      if (this.metrics) this.metrics.tablesRejected += 1;
      emit(this.onEvent, { type: 'merchant_onboarding_routing.table_rejected', code: table.code });
      return this.reject(
        validated.applicationId,
        'ROUTING_TABLE_REJECTED',
        503,
        'Merchant onboarding routing table did not verify; launches are refused',
        [table.code, table.message],
      );
    }
    const existing = await this.store.findReceipt(validated.applicationId);
    let decision: MerchantOnboardingRouteDecision;
    try {
      decision = await resolveMerchantOnboardingRoute(table.verified, {
        tenantId: validated.tenantId,
        merchantId: validated.merchantId,
        countryCode: validated.countryCode,
        ...(validated.subdivisionCode === undefined ? {} : { subdivisionCode: validated.subdivisionCode }),
        settlementCurrency: validated.settlementCurrency,
        projectedMonthlyVolumeUsd: validated.projectedMonthlyVolumeUsd,
        at: this.now(),
      });
    } catch (error) {
      if (!(error instanceof MerchantOnboardingRoutingError)) throw error;
      const code: MerchantOnboardingRouteOutcomeCode =
        error.code === 'UNMAPPED_JURISDICTION' ? 'JURISDICTION_UNMAPPED' : 'SETTLEMENT_CURRENCY_UNSUPPORTED';
      return this.reject(
        validated.applicationId,
        code,
        422,
        'Merchant onboarding application cannot be routed in its jurisdiction',
        [error.code, error.message],
      );
    }
    if (existing) {
      if (this.metrics) this.metrics.receiptsReplayed += 1;
      emit(this.onEvent, {
        type: 'merchant_onboarding_routing.receipt_replayed',
        applicationId: validated.applicationId,
        receiptHead: existing.digest,
      });
      return {
        status: 200,
        code: decision.manualReview ? 'ROUTE_RESOLVED_MANUAL_REVIEW' : 'ROUTE_RESOLVED',
        replayed: true,
        route: decision,
        receipt: existing,
      };
    }
    const receipts = await this.store.listReceipts();
    const previous = receipts.length > 0 ? receipts[receipts.length - 1] : null;
    const receiptInput: MerchantOnboardingRouteReceiptInput = {
      receiptId: validated.applicationId,
      tenantId: validated.tenantId,
      merchantId: validated.merchantId,
      jurisdiction: decision.matchedJurisdiction,
      settlementCurrency: validated.settlementCurrency,
      tableVersion: decision.tableVersion,
      kid: decision.kid,
      kybProvider: decision.kybProvider,
      payoutRail: decision.payoutRail,
      manualReview: decision.manualReview,
      issuedAt: this.now(),
    };
    const receipt = await appendMerchantOnboardingRouteReceipt(previous, receiptInput);
    await this.store.appendReceipt(receipt);
    if (this.metrics) {
      this.metrics.receiptsAppended += 1;
      this.metrics.applicationsRouted += 1;
      if (decision.manualReview) this.metrics.manualReviewsQueued += 1;
    }
    emit(this.onEvent, {
      type: 'merchant_onboarding_routing.routed',
      applicationId: validated.applicationId,
      tenantId: validated.tenantId,
      merchantId: validated.merchantId,
      jurisdiction: decision.matchedJurisdiction,
      tableVersion: decision.tableVersion,
      manualReview: decision.manualReview,
      receiptHead: receipt.digest,
    });
    return {
      status: 200,
      code: decision.manualReview ? 'ROUTE_RESOLVED_MANUAL_REVIEW' : 'ROUTE_RESOLVED',
      replayed: false,
      route: decision,
      receipt,
    };
  }
  async verifyReceiptChain(): Promise<boolean> {
    const receipts = await this.store.listReceipts();
    const result = await verifyMerchantOnboardingRouteReceiptChain(receipts);
    return result.ok;
  }
  async listReceipts(): Promise<readonly MerchantOnboardingRouteReceipt[]> {
    return this.store.listReceipts();
  }
}
