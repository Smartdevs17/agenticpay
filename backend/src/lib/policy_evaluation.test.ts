import { describe, expect, it } from 'vitest';
import { SelfServePolicyService } from './policy_evaluation';

describe('backend/src/lib/policy_evaluation SelfServePolicyService (#1719)', () => {
  it('merges tenant custom rules over defaults and excludes dry-run evaluations from audit log', () => {
    const svc = new SelfServePolicyService({ clock: () => 1_700_000_000_000 });
    svc.setTenantRules('tenant-custom', [
      {
        id: 'tenant-refund-cap',
        description: 'Require step-up on refunds over $500',
        effect: 'require_step_up',
        actions: ['refund_escrow'],
        maxAmountMinor: 50_000,
      },
    ]);

    const dry = svc.evaluate({
      requestId: 'r-dry',
      tenantId: 'tenant-custom',
      actorId: 'u-1',
      action: 'refund_escrow',
      amountMinor: 80_000,
      countryCode: 'US',
      kycVerified: true,
      actionsUsedToday: 1,
      dryRun: true,
    });
    expect(dry.decision).toBe('require_step_up');
    expect(svc.getAuditLog('tenant-custom')).toHaveLength(0);

    const live = svc.evaluate({
      requestId: 'r-live',
      tenantId: 'tenant-custom',
      actorId: 'u-1',
      action: 'refund_escrow',
      amountMinor: 25_000,
      countryCode: 'US',
      kycVerified: true,
      actionsUsedToday: 1,
    });
    expect(live.allowed).toBe(true);
    expect(svc.getAuditLog('tenant-custom')).toHaveLength(1);
  });
});
