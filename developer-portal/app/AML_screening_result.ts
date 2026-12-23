/**
 * Developer Portal controller for viewing and inspecting per-region AML screening results (#1723).
 */

import {
  AmlScreeningRegionRouter,
  DEFAULT_AML_REGION_RULES,
  type AmlDecision,
  type AmlRegion,
  type AmlRegionRouterOptions,
  type AmlScreeningResultEvent,
  type RoutedAmlDispatch,
} from '../../backend/src/events/AML_screening_result';

export interface AmlPortalRow {
  readonly eventId: string;
  readonly screeningId: string;
  readonly region: AmlRegion;
  readonly queueName: string;
  readonly decision: AmlDecision;
  readonly riskBand: RoutedAmlDispatch['riskBand'];
  readonly requiresManualReview: boolean;
  readonly routedAtMs: number;
}

export interface AmlRegionSummary {
  readonly region: AmlRegion;
  readonly queueName: string;
  readonly total: number;
  readonly pendingReview: number;
  readonly blocked: number;
}

export interface AmlPortalDashboardView {
  readonly totalProcessed: number;
  readonly deadLetterCount: number;
  readonly rows: readonly AmlPortalRow[];
  readonly regionSummaries: readonly AmlRegionSummary[];
}

export function createAmlScreeningPortalController(options: AmlRegionRouterOptions) {
  const router = new AmlScreeningRegionRouter(options);
  const history: AmlPortalRow[] = [];

  return {
    async ingestScreeningResult(event: AmlScreeningResultEvent): Promise<RoutedAmlDispatch> {
      const dispatch = await router.route(event);
      if (!dispatch.deduplicated) {
        history.unshift({
          eventId: dispatch.eventId,
          screeningId: dispatch.screeningId,
          region: dispatch.region,
          queueName: dispatch.queueName,
          decision: dispatch.effectiveDecision,
          riskBand: dispatch.riskBand,
          requiresManualReview: dispatch.requiresManualReview,
          routedAtMs: dispatch.routedAtMs,
        });
      }
      return dispatch;
    },

    getDashboardView(regionFilter?: AmlRegion): AmlPortalDashboardView {
      const rows = regionFilter ? history.filter((r) => r.region === regionFilter) : [...history];
      const rules = options.rules ?? DEFAULT_AML_REGION_RULES;
      const regionSummaries: AmlRegionSummary[] = rules.map((rule) => {
        const subset = history.filter((r) => r.region === rule.region);
        return {
          region: rule.region,
          queueName: rule.queueName,
          total: subset.length,
          pendingReview: subset.filter((r) => r.requiresManualReview).length,
          blocked: subset.filter((r) => r.decision === 'block').length,
        };
      });

      return {
        totalProcessed: history.length,
        deadLetterCount: router.getDeadLetters().length,
        rows,
        regionSummaries,
      };
    },

    getMetrics() {
      return router.getMetrics();
    },
  };
}
