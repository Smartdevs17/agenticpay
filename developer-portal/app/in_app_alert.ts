import {
  InAppAlertService,
  type AlertDeliveryMode,
  type AlertMetricsSnapshot,
  type InAppAlert,
  type InAppAlertServiceOptions,
  type PublishAlertInput,
} from '../../packages/payment-types/in_app_alert';

export interface PortalAlertBannerView {
  tenantId: string;
  mode: AlertDeliveryMode;
  showDegradedBanner: boolean;
  degradedMessage?: string;
  unreadCount: number;
  criticalCount: number;
  alerts: InAppAlert[];
  metrics: AlertMetricsSnapshot;
}

export function createInAppAlertPortalController(options: InAppAlertServiceOptions = {}) {
  const service = new InAppAlertService(options);

  return {
    async loadBannerView(tenantId: string): Promise<PortalAlertBannerView> {
      const feed = await service.listActive(tenantId);
      const criticalCount = feed.alerts.filter((a) => a.severity === 'critical').length;
      return {
        tenantId,
        mode: feed.mode,
        showDegradedBanner: feed.mode !== 'live',
        degradedMessage: feed.degradedReason,
        unreadCount: feed.alerts.length,
        criticalCount,
        alerts: feed.alerts,
        metrics: service.getMetrics(),
      };
    },
    async publishAlert(input: PublishAlertInput) {
      return service.publish(input);
    },
    async acknowledge(tenantId: string, alertId: string) {
      return service.updateStatus(tenantId, alertId, 'acknowledged');
    },
    async dismiss(tenantId: string, alertId: string) {
      return service.updateStatus(tenantId, alertId, 'dismissed');
    },
    getMode(): AlertDeliveryMode {
      return service.getMode();
    },
    getMetrics(): AlertMetricsSnapshot {
      return service.getMetrics();
    },
  };
}
