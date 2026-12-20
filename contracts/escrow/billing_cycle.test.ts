import { describe, expect, it } from 'vitest';
import {
  BillingCycleError,
  EscrowBillingCycleError,
  EscrowBillingCycleRouter,
  verifyCycleCommitment,
} from './billing_cycle.js';
import { createBillingCycleTelemetry } from '../../packages/agent-sdk/billing_cycle/index.js';

const SECRET = 'e'.repeat(32);
const NOW = 1_800_000_000_000;

describe('escrow billing cycle jurisdictional router (#1757)', () => {
  it('routes, signs, and transitions escrow billing cycles idempotently', () => {
    const logs: string[] = [];
    const router = new EscrowBillingCycleRouter({
      signingSecret: SECRET,
      now: () => NOW,
      telemetry: createBillingCycleTelemetry((line) => logs.push(line)),
    });

    const first = router.scheduleCycle({
      subscriptionId: 'sub_uk_1',
      orgId: 'org_london',
      country: 'GB',
      cadence: 'monthly',
      cycleIndex: 0,
      anchorTimestampMs: Date.UTC(2026, 2, 1),
      baseAmountMinor: 25_000n,
    });

    expect(first.duplicate).toBe(false);
    expect(first.commitment.escrowVaultId).toBe('vault_uk_fps_01');
    expect(first.commitment.settlementRail).toBe('faster_payments');
    expect(first.commitment.taxMinor).toBe(5_000n);
    expect(first.commitment.totalMinor).toBe(30_000n);
    expect(verifyCycleCommitment(first.commitment, SECRET)).toBe(true);
    expect(
      verifyCycleCommitment(
        { ...first.commitment, totalMinor: 1n },
        SECRET,
      ),
    ).toBe(false);

    // Idempotent replay.
    const replay = router.scheduleCycle({
      subscriptionId: 'sub_uk_1',
      orgId: 'org_london',
      country: 'GB',
      cadence: 'monthly',
      cycleIndex: 0,
      anchorTimestampMs: Date.UTC(2026, 2, 1),
      baseAmountMinor: 25_000n,
    });
    expect(replay.duplicate).toBe(true);

    // Monotonic next cycle succeeds, skipping ahead fails.
    expect(() =>
      router.scheduleCycle({
        subscriptionId: 'sub_uk_1',
        orgId: 'org_london',
        country: 'GB',
        cadence: 'monthly',
        cycleIndex: 2,
        anchorTimestampMs: Date.UTC(2026, 2, 1),
        baseAmountMinor: 25_000n,
      }),
    ).toThrow(EscrowBillingCycleError);

    const funded = router.transitionStatus('sub_uk_1', 0, 'funded', 'relayer');
    expect(funded.status).toBe('funded');
    const settled = router.transitionStatus(
      'sub_uk_1',
      0,
      'settled',
      'relayer',
    );
    expect(settled.status).toBe('settled');

    // Terminal state cannot transition further.
    expect(() =>
      router.transitionStatus('sub_uk_1', 0, 'refunded', 'ops'),
    ).toThrow(/cannot transition/);
    expect(logs.some((l) => l.includes('escrow_billing_cycle.scheduled'))).toBe(
      true,
    );
  });

  it('rejects blocked jurisdictions before creating any escrow commitment', () => {
    const router = new EscrowBillingCycleRouter({
      signingSecret: SECRET,
      now: () => NOW,
      telemetry: createBillingCycleTelemetry(() => {}),
    });

    expect(() =>
      router.scheduleCycle({
        subscriptionId: 'sub_blocked',
        orgId: 'org_x',
        country: 'IR',
        cadence: 'monthly',
        cycleIndex: 0,
        anchorTimestampMs: Date.UTC(2026, 2, 1),
        baseAmountMinor: 10_000n,
      }),
    ).toThrow(BillingCycleError);

    expect(router.getCommitment('sub_blocked', 0)).toBeNull();
  });
});
