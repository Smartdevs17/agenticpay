import { describe, expect, it } from 'vitest';
import {
  LoyaltyCreditLedger,
  LoyaltyCreditWebhookReceiver,
  createLoyaltyCreditEvents,
  signLoyaltyWebhookPayload,
  verifyOverrideAuditChain,
} from './index.js';

const SECRET = 'loyalty-webhook-secret-key-at-least-32-characters';

describe('LoyaltyCreditWebhookReceiver & operator override ledger (#1737)', () => {
  it('processes signed issue/redeem/void webhooks idempotently and enforces automated caps', async () => {
    const now = 1_700_000_000;
    const events = createLoyaltyCreditEvents(() => {});
    const ledger = new LoyaltyCreditLedger({
      maxSingleCreditMinor: 25_000,
      maxCustomerBalanceMinor: 40_000,
      nowSeconds: () => now,
      events,
    });
    const receiver = new LoyaltyCreditWebhookReceiver({
      secrets: [SECRET],
      ledger,
      nowSeconds: () => now,
    });

    const send = async (payload: Record<string, unknown>) => {
      const raw = JSON.stringify(payload);
      return receiver.handle(raw, signLoyaltyWebhookPayload(SECRET, raw, now));
    };

    const issued = await send({
      id: 'evt_lc_1',
      type: 'loyalty.credit.issued',
      data: {
        creditId: 'crd_1',
        tenantId: 'ten_1',
        customerId: 'cust_1',
        amountMinor: 20_000,
        currency: 'USD',
        campaignId: 'welcome',
      },
    });
    expect(issued.status).toBe(200);
    expect(ledger.getActiveBalance('ten_1', 'cust_1', 'USD')).toBe(20_000);

    // Duplicate delivery returns duplicate: true without double-crediting
    const dup = await send({
      id: 'evt_lc_1',
      type: 'loyalty.credit.issued',
      data: {
        creditId: 'crd_1',
        tenantId: 'ten_1',
        customerId: 'cust_1',
        amountMinor: 20_000,
        currency: 'USD',
      },
    });
    expect(dup.duplicate).toBe(true);
    expect(ledger.getActiveBalance('ten_1', 'cust_1', 'USD')).toBe(20_000);

    // Exceeding automated single-credit cap is refused (must go through operator override)
    const capped = await send({
      id: 'evt_lc_cap',
      type: 'loyalty.credit.issued',
      data: {
        creditId: 'crd_big',
        tenantId: 'ten_1',
        customerId: 'cust_1',
        amountMinor: 30_000,
        currency: 'USD',
      },
    });
    expect(capped.status).toBe(422);
    expect(capped.body.error).toMatchObject({ code: 'CREDIT_CAP_EXCEEDED' });

    // Redeem 7_500 leaving 12_500
    const redeemed = await send({
      id: 'evt_lc_redeem',
      type: 'loyalty.credit.redeemed',
      data: {
        tenantId: 'ten_1',
        customerId: 'cust_1',
        amountMinor: 7_500,
        currency: 'USD',
      },
    });
    expect(redeemed.status).toBe(200);
    expect(redeemed.body.balanceMinor).toBe(12_500);

    // Over-redemption fails cleanly
    const overRedeem = await send({
      id: 'evt_lc_over',
      type: 'loyalty.credit.redeemed',
      data: {
        tenantId: 'ten_1',
        customerId: 'cust_1',
        amountMinor: 99_999,
        currency: 'USD',
      },
    });
    expect(overRedeem.status).toBe(422);
    expect(overRedeem.body.error).toMatchObject({ code: 'INSUFFICIENT_BALANCE' });

    // Bad signature returns 401
    expect((await receiver.handle('{}', 't=1700000000,v1=' + 'a'.repeat(64))).status).toBe(401);
  });

  it('supports audited operator override grant, clawback, expiry extension, and hash-chain verification', () => {
    const now = 1_700_000_000;
    const ledger = new LoyaltyCreditLedger({
      maxSingleCreditMinor: 25_000,
      maxOperatorOverrideMinor: 100_000,
      nowSeconds: () => now,
    });

    // Authorized operator grants above automated cap
    const granted = ledger.applyOperatorOverride({
      tenantId: 'ten_1',
      customerId: 'cust_1',
      action: 'grant',
      creditId: 'crd_ovr_1',
      amountMinor: 75_000,
      currency: 'USD',
      operatorId: 'ops_alice',
      operatorRole: 'ops_override',
      reason: 'Service outage goodwill credit approved by support lead',
      ticketRef: 'INC-4021',
      idempotencyKey: 'ovr_key_1',
    });
    expect(granted.replayed).toBe(false);
    expect(granted.balanceMinor).toBe(75_000);

    // Idempotent replay returns same override without duplicating credit
    const replay = ledger.applyOperatorOverride({
      tenantId: 'ten_1',
      customerId: 'cust_1',
      action: 'grant',
      creditId: 'crd_ovr_1',
      amountMinor: 75_000,
      currency: 'USD',
      operatorId: 'ops_alice',
      operatorRole: 'ops_override',
      reason: 'Service outage goodwill credit approved by support lead',
      ticketRef: 'INC-4021',
      idempotencyKey: 'ovr_key_1',
    });
    expect(replay.replayed).toBe(true);
    expect(ledger.getActiveBalance('ten_1', 'cust_1', 'USD')).toBe(75_000);

    // Partial clawback
    const clawed = ledger.applyOperatorOverride({
      tenantId: 'ten_1',
      customerId: 'cust_1',
      action: 'clawback',
      creditId: 'crd_ovr_1',
      amountMinor: 15_000,
      currency: 'USD',
      operatorId: 'ops_alice',
      operatorRole: 'admin',
      reason: 'Partial adjustment after invoice recalculation',
      ticketRef: 'INC-4022',
      idempotencyKey: 'ovr_key_2',
    });
    expect(clawed.balanceMinor).toBe(60_000);
    expect(clawed.override.deltaMinor).toBe(-15_000);

    // Extend expiry
    const extended = ledger.applyOperatorOverride({
      tenantId: 'ten_1',
      customerId: 'cust_1',
      action: 'extend_expiry',
      creditId: 'crd_ovr_1',
      currency: 'USD',
      newExpiresAt: now + 86_400,
      operatorId: 'ops_alice',
      operatorRole: 'owner',
      reason: 'Customer requested 24h extension during checkout',
      ticketRef: 'INC-4023',
      idempotencyKey: 'ovr_key_3',
    });
    expect(extended.grant.expiresAt).toBe(now + 86_400);

    const trail = ledger.listOverrideAudit();
    expect(trail).toHaveLength(3);
    expect(verifyOverrideAuditChain(trail)).toBe(true);

    // Tampering breaks hash chain verification
    const tampered = trail.map((entry, idx) => (idx === 1 ? { ...entry, deltaMinor: -1 } : entry));
    expect(verifyOverrideAuditChain(tampered)).toBe(false);
  });
});
