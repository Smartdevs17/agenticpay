import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendNotification = vi.fn();
vi.mock('../../../../services/push.js', () => ({
  pushService: { sendNotification: (...args: unknown[]) => sendNotification(...args) },
}));

import { PushChannel } from '../push.js';

describe('PushChannel delivery log', () => {
  beforeEach(() => {
    sendNotification.mockReset();
    sendNotification.mockResolvedValue({ sent: 1 });
  });

  it('chains each delivery to the one before it and verifies clean', async () => {
    const channel = new PushChannel();
    await channel.send('user-1', 'Shipped', 'Your order left the warehouse');
    sendNotification.mockResolvedValue({ sent: 0 });
    await channel.send('user-2', 'Refund', 'Your refund is on its way');

    const log = channel.getDeliveryLog();
    expect(log.map((e) => e.sequence)).toEqual([1, 2]);
    expect(log[0]!.previousHash).toMatch(/^0{64}$/);
    expect(log[1]!.previousHash).toBe(log[0]!.hash);
    expect(log.map((e) => e.details)).toEqual([
      expect.objectContaining({ success: true }),
      expect.objectContaining({ success: false }),
    ]);
    expect(channel.verifyDeliveryLog()).toEqual({ valid: true, checked: 2 });
  });

  it('does not store the notification body in the log', async () => {
    const channel = new PushChannel();
    await channel.send('user-1', 'Private title', 'Sensitive body text');
    expect(JSON.stringify(channel.getDeliveryLog())).not.toContain('Sensitive body text');
    expect(JSON.stringify(channel.getDeliveryLog())).not.toContain('Private title');
  });

  it('detects an edited delivery record', async () => {
    const channel = new PushChannel();
    await channel.send('user-1', 'Shipped', 'body');
    await channel.send('user-2', 'Refund', 'body');

    (channel.getDeliveryLog()[0]!.details as Record<string, unknown>).success = false;

    expect(channel.verifyDeliveryLog()).toMatchObject({ valid: false, brokenAt: 1, reason: 'hash' });
  });
});
