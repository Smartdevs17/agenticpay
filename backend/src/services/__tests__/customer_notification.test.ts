import { describe, expect, it, vi } from 'vitest';
import type { Notification } from '../../notifications/channel-interface.js';
import {
  createCustomerNotificationActions,
  type CustomerNotificationDeps,
  type DispatchOutcome,
} from '../customer_notification.js';

const delivered: DispatchOutcome = {
  success: true,
  deliveries: [
    { channelId: 'email', success: true },
    { channelId: 'sms', success: false },
  ],
};

function setup(overrides: Partial<CustomerNotificationDeps> = {}) {
  let clock = Date.parse('2026-12-19T10:00:00Z');
  let ids = 0;
  const dispatch = vi.fn(async (_n: Notification): Promise<DispatchOutcome> => delivered);
  const observe = vi.fn();
  const actions = createCustomerNotificationActions({
    dispatch,
    observe,
    now: () => new Date(clock),
    newId: () => `n-${++ids}`,
    dedupeWindowMs: 60_000,
    ...overrides,
  });
  return { actions, dispatch, observe, advance: (ms: number) => (clock += ms) };
}

const funded = { escrowId: 'esc-1', amount: '250', asset: 'USDC' };

describe('customer notification server actions (#1788)', () => {
  it('validates, renders and dispatches a typed event', async () => {
    const { actions, dispatch, observe } = setup();
    const result = await actions.escrowFunded('cust-1', funded);

    expect(result).toEqual({ status: 'sent', notificationId: 'n-1', channels: ['email'] });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0]).toEqual({
      id: 'n-1',
      userId: 'cust-1',
      eventType: 'customer.escrow.funded',
      title: 'Escrow funded',
      body: '250 USDC is now held in escrow esc-1.',
      data: funded,
      priority: 'normal',
      createdAt: new Date('2026-12-19T10:00:00Z'),
    });
    expect(observe).toHaveBeenCalledWith({ type: 'escrow.funded', status: 'sent' });
  });

  it('sends a replayed event once within the window and again after it', async () => {
    const { actions, dispatch, advance } = setup();
    await actions.escrowFunded('cust-1', funded);
    expect(await actions.escrowFunded('cust-1', funded)).toEqual({ status: 'duplicate', notificationId: 'n-1' });
    expect(dispatch).toHaveBeenCalledTimes(1);

    // Another customer, or another milestone, is not a duplicate.
    expect((await actions.escrowFunded('cust-2', funded)).status).toBe('sent');
    advance(60_000);
    expect((await actions.escrowFunded('cust-1', funded)).status).toBe('sent');
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it('collapses two concurrent deliveries of one event', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const dispatch = vi.fn(async () => {
      await gate;
      return delivered;
    });
    const { actions } = setup({ dispatch });
    const a = actions.escrowFunded('cust-1', funded);
    const b = actions.escrowFunded('cust-1', funded);
    release();
    expect(await a).toMatchObject({ status: 'sent', notificationId: 'n-1' });
    expect(await b).toEqual({ status: 'duplicate', notificationId: 'n-1' });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('reports failure without remembering it, so a retry goes out', async () => {
    const dispatch = vi
      .fn<(n: Notification) => Promise<DispatchOutcome>>()
      .mockResolvedValueOnce({ success: false, deliveries: [{ channelId: 'email', success: false }] })
      .mockRejectedValueOnce(new Error('smtp down'))
      .mockResolvedValueOnce(delivered);
    const onDispatchError = vi.fn();
    const { actions, observe } = setup({ dispatch, onDispatchError });

    expect(await actions.escrowFunded('cust-1', funded)).toEqual({
      status: 'failed',
      notificationId: 'n-1',
      reason: 'no_channel_delivered',
    });
    expect(await actions.escrowFunded('cust-1', funded)).toEqual({
      status: 'failed',
      notificationId: 'n-2',
      reason: 'dispatch_error',
    });
    expect(onDispatchError).toHaveBeenCalledWith(expect.any(Error), 'escrow.funded');
    expect(await actions.escrowFunded('cust-1', funded)).toMatchObject({ status: 'sent', notificationId: 'n-3' });
    expect(observe.mock.calls.map(([e]) => e.status)).toEqual(['failed', 'failed', 'sent']);
  });

  it('rejects bad customer ids and payloads without dispatching', async () => {
    const { actions, dispatch, observe } = setup();
    const result = await actions.notify('cust 1', 'escrow.funded', { ...funded, amount: '-5' });
    expect(result).toEqual({
      status: 'rejected',
      issues: [
        { field: 'customerId', message: expect.any(String) },
        { field: 'amount', message: expect.any(String) },
      ],
    });
    expect(await actions.notify('cust-1', 'escrow.exploded', {})).toMatchObject({ status: 'rejected' });
    expect(dispatch).not.toHaveBeenCalled();
    // Only the known event type is counted; unknown types carry no type to count.
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledWith({ type: 'escrow.funded', status: 'rejected' });
  });

  it('exposes one typed action per event type', async () => {
    const { actions, dispatch } = setup();
    await actions.milestoneReleased('c', { escrowId: 'e', milestoneId: 'm', amount: '1', asset: 'USDC' });
    await actions.escrowDisputed('c', { escrowId: 'e', disputeId: 'd' });
    await actions.disputeResolved('c', { escrowId: 'e', disputeId: 'd', outcome: 'refunded' });
    await actions.escrowRefunded('c', { escrowId: 'e', amount: '1', asset: 'USDC' });
    await actions.escrowExpiring('c', { escrowId: 'e', expiresAt: '2026-12-25T00:00:00Z' });
    expect(dispatch.mock.calls.map(([n]) => n.eventType)).toEqual([
      'customer.milestone.released',
      'customer.escrow.disputed',
      'customer.dispute.resolved',
      'customer.escrow.refunded',
      'customer.escrow.expiring',
    ]);
  });

  it('forgets the oldest sends once over the memory cap', async () => {
    const { actions, dispatch } = setup({ maxRemembered: 2 });
    for (const id of ['e1', 'e2', 'e3']) await actions.escrowFunded('c', { ...funded, escrowId: id });
    expect((await actions.escrowFunded('c', { ...funded, escrowId: 'e3' })).status).toBe('duplicate');
    expect((await actions.escrowFunded('c', { ...funded, escrowId: 'e1' })).status).toBe('sent');
    expect(dispatch).toHaveBeenCalledTimes(4);
  });
});
