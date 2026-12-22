import { describe, expect, it, vi } from 'vitest';
import { createInAppAlertPortalController } from './in_app_alert';

describe('developer-portal in_app_alert controller (#1724)', () => {
  it('renders degraded banner state when primary fails and updates counts on dismiss', async () => {
    const controller = createInAppAlertPortalController({
      primary: {
        publish: vi.fn().mockRejectedValue(new Error('backend timeout')),
        listActive: vi.fn().mockRejectedValue(new Error('backend timeout')),
        updateStatus: vi.fn().mockRejectedValue(new Error('backend timeout')),
      },
      failureThreshold: 1,
    });

    const pub = await controller.publishAlert({
      tenantId: 'merchant-9',
      severity: 'critical',
      title: 'Settlement delayed',
      message: 'Horizon fallback active',
    });

    const view1 = await controller.loadBannerView('merchant-9');
    expect(view1.showDegradedBanner).toBe(true);
    expect(view1.mode).toBe('fallback_only');
    expect(view1.unreadCount).toBe(1);
    expect(view1.criticalCount).toBe(1);

    await controller.dismiss('merchant-9', pub.alert.id);
    const view2 = await controller.loadBannerView('merchant-9');
    expect(view2.unreadCount).toBe(0);
    expect(view2.criticalCount).toBe(0);
  });
});
