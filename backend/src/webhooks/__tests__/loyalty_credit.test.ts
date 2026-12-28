import { describe, expect, it } from 'vitest';
import {
  LoyaltyCreditWebhookReceiver,
  parseLoyaltyCreditSecrets,
  signLoyaltyCreditPayload,
  verifyLoyaltyCreditSignature,
} from '../loyalty_credit.js';

const SECRET = 'l'.repeat(40);
const NOW = 1_800_000_000_000;
const NOW_SECONDS = NOW / 1000;

function delivery(id: string, type: string, data: Record<string, unknown>, timestamp = NOW_SECONDS) {
  const payload = JSON.stringify({ id, type, data });
  return { payload, signature: signLoyaltyCreditPayload(SECRET, payload, timestamp) };
}

function setup() {
  const lines: string[] = [];
  const receiver = new LoyaltyCreditWebhookReceiver({
    secrets: [SECRET],
    now: () => NOW,
    log: (line) => lines.push(line),
  });
  return { receiver, lines };
}

describe('loyalty credit webhook receiver (#1737)', () => {
  it('credits, redeems and reverses balances once', () => {
    const { receiver, lines } = setup();
    const credit = delivery('evt_credit', 'loyalty.earned', {
      accountId: 'member_1',
      transactionId: 'tx_1',
      points: '500',
    });
    expect(receiver.handle(credit.payload, credit.signature)).toMatchObject({
      status: 200,
      body: { data: { accountId: 'member_1', balance: '500' } },
    });
    expect(receiver.handle(credit.payload, credit.signature)).toMatchObject({ status: 200, duplicate: true });

    const redeem = delivery('evt_redeem', 'loyalty.redeemed', {
      customerId: 'member_1',
      redemptionId: 'tx_2',
      amountPoints: '125',
    });
    expect(receiver.handle(redeem.payload, redeem.signature)).toMatchObject({
      status: 200,
      body: { data: { balance: '375' } },
    });

    const reversal = delivery('evt_reverse', 'loyalty.reversed', {
      memberId: 'member_1',
      creditId: 'tx_3',
      points: '75',
    });
    expect(receiver.handle(reversal.payload, reversal.signature).status).toBe(200);
    expect(receiver.getBalance('member_1')).toBe('300');
    expect(receiver.getTransaction('tx_1')).toMatchObject({ accountId: 'member_1', balance: '500' });
    expect(lines.some((line) => line.includes('loyalty_credit.applied'))).toBe(true);
  });

  it('refuses insufficient balances and conflicting transaction ids', () => {
    const { receiver } = setup();
    const redeem = delivery('evt_empty', 'loyalty.redeemed', {
      accountId: 'member_2',
      transactionId: 'tx_empty',
      points: '1',
    });
    expect(receiver.handle(redeem.payload, redeem.signature)).toMatchObject({
      status: 409,
      body: { error: { code: 'INSUFFICIENT_BALANCE' } },
    });

    const first = delivery('evt_a', 'loyalty.credited', {
      accountId: 'member_2',
      transactionId: 'tx_same',
      points: '10',
    });
    expect(receiver.handle(first.payload, first.signature).status).toBe(200);
    const conflict = delivery('evt_b', 'loyalty.credited', {
      accountId: 'member_2',
      transactionId: 'tx_same',
      points: '11',
    });
    expect(receiver.handle(conflict.payload, conflict.signature).status).toBe(409);
  });

  it('supports signed adjustments and rejects bad signatures and payloads', () => {
    const { receiver } = setup();
    const adjustment = delivery('evt_adjust', 'loyalty.balance_adjusted', {
      accountId: 'member_3',
      transactionId: 'tx_adjust',
      points: '-25',
      reason: 'correction',
    });
    expect(receiver.handle(adjustment.payload, adjustment.signature)).toMatchObject({
      status: 200,
      body: { data: { balance: '-25' } },
    });

    const bad = delivery('evt_bad', 'loyalty.credited', {
      accountId: 'member_1',
      transactionId: 'tx_bad',
      points: '10',
    });
    expect(receiver.handle(bad.payload, 't=0,v1=' + '0'.repeat(64)).status).toBe(401);
    expect(receiver.handle(JSON.stringify({ id: 'bad' }), bad.signature).status).toBe(400);

    const stale = delivery('evt_stale', 'loyalty.credited', {
      accountId: 'member_1',
      transactionId: 'tx_stale',
      points: '10',
    }, NOW_SECONDS - 1000);
    expect(receiver.handle(stale.payload, stale.signature).status).toBe(401);

    const unconfigured = new LoyaltyCreditWebhookReceiver({ secrets: [], now: () => NOW, log: () => {} });
    expect(unconfigured.handle(bad.payload, bad.signature).status).toBe(503);
    expect(parseLoyaltyCreditSecrets('short')).toEqual([]);
    expect(verifyLoyaltyCreditSignature(bad.signature, bad.payload, [SECRET], NOW_SECONDS).ok).toBe(true);
  });
});
