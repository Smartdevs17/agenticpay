import { describe, expect, it, vi } from 'vitest';
import { applyOnRampEvent, createOnRampProgress, parseOnRampProgress } from '../../../../contracts/escrow/fiat_on_ramp';
import {
  createFiatOnRampScreen,
  createFiatOnRampScreenModel,
  type OnRampGateway,
  type OnRampScreenEvent,
} from './index';

const REQUEST = {
  sessionId: 's1',
  userId: 'u1',
  escrowId: 'esc1',
  fiatCurrency: 'USD',
  fiatAmountMinor: 5_000,
  asset: 'USDC',
};

function setup(overrides: Partial<OnRampGateway> = {}) {
  const clock = { now: 1_000 };
  const data = new Map<string, string>();
  const storage = {
    getItem: async (key: string) => data.get(key) ?? null,
    setItem: async (key: string, value: string) => void data.set(key, value),
  };
  const gateway = {
    quote: vi.fn(async () => ({ quoteId: 'q1', assetAmount: '49000000', expiresAt: clock.now + 60_000 })),
    checkKyc: vi.fn(async () => ({ status: 'approved' as const, kycReference: 'kyc1' })),
    collectPayment: vi.fn(async () => ({ status: 'confirmed' as const, paymentReference: 'pay1' })),
    fundEscrow: vi.fn(async () => ({ escrowTxHash: 'tx1' })),
    ...overrides,
  } as OnRampGateway;
  const events: OnRampScreenEvent[] = [];
  const open = () =>
    createFiatOnRampScreen({ storage, gateway, now: () => clock.now, onEvent: (event) => events.push(event) });
  return { open, gateway, clock, data, events };
}

describe('fiat on-ramp screen', () => {
  it('runs to completion and resumes from storage between steps', async () => {
    const { open, events } = setup();
    await open().start(REQUEST);
    for (const expected of ['kyc', 'payment', 'escrow', 'completed']) {
      // A new screen each time stands in for reopening the app.
      expect((await open().advance('s1')).step).toBe(expected);
    }
    const done = await open().start(REQUEST);
    expect(createFiatOnRampScreenModel(done)).toMatchObject({ heading: 'Escrow funded', stepNumber: 5 });
    expect(events.map((e) => e.name)).toContain('fiat_on_ramp.resumed');
  });

  it('re-quotes an expired quote and keeps the KYC result', async () => {
    const { open, clock, gateway } = setup();
    const screen = open();
    await screen.start(REQUEST);
    await screen.advance('s1');
    await screen.advance('s1');
    clock.now += 60_000;
    expect((await screen.advance('s1')).step).toBe('quote');
    expect((await screen.advance('s1')).step).toBe('payment');
    expect(gateway.checkKyc).toHaveBeenCalledTimes(1);
    expect(gateway.collectPayment).not.toHaveBeenCalled();
  });

  it('keeps a payment with an unknown outcome locked and repeats it with the same key', async () => {
    const collectPayment = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValue({ status: 'confirmed', paymentReference: 'pay1' });
    const { open, clock } = setup({ collectPayment });
    const screen = open();
    await screen.start(REQUEST);
    await screen.advance('s1');
    await screen.advance('s1');
    await expect(screen.advance('s1')).rejects.toThrow('timeout');

    clock.now += 3_600_000;
    const stored = await open().resume('s1');
    expect(createFiatOnRampScreenModel(stored!)).toMatchObject({ actionLabel: 'Check payment', canCancel: false });
    await expect(open().cancel('s1')).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    expect((await open().advance('s1')).step).toBe('escrow');
    expect(collectPayment.mock.calls.map((call) => call[1])).toEqual(['s1:payment', 's1:payment']);
  });

  it('unlocks after a decline', async () => {
    const { open } = setup({ collectPayment: vi.fn(async () => ({ status: 'declined' as const })) });
    const screen = open();
    await screen.start(REQUEST);
    await screen.advance('s1');
    await screen.advance('s1');
    expect(await screen.advance('s1')).toMatchObject({ step: 'payment', paymentStarted: false });
    expect((await screen.cancel('s1')).step).toBe('cancelled');
  });

  it('runs a step once on a double tap', async () => {
    const { open, gateway } = setup();
    const screen = open();
    await screen.start(REQUEST);
    await Promise.all([screen.advance('s1'), screen.advance('s1')]);
    expect(gateway.quote).toHaveBeenCalledTimes(1);
  });

  it('waits while KYC is pending', async () => {
    const { open } = setup({ checkKyc: vi.fn(async () => ({ status: 'pending' as const })) });
    const screen = open();
    await screen.start(REQUEST);
    await screen.advance('s1');
    expect((await screen.advance('s1')).step).toBe('kyc');
  });
});

describe('on-ramp progress', () => {
  it('rejects bad requests and out-of-order events', () => {
    expect(() => createOnRampProgress({ ...REQUEST, fiatAmountMinor: 1.5 }, 0)).toThrow('invalid on-ramp request');
    expect(() => applyOnRampEvent(createOnRampProgress(REQUEST, 0), { type: 'escrow_funded', escrowTxHash: 't' }, 1))
      .toThrow('not allowed');
  });

  it('refuses a corrupt snapshot instead of restarting', async () => {
    const { open, data } = setup();
    data.set('fiat_on_ramp:s1', JSON.stringify({ ...createOnRampProgress(REQUEST, 0), step: 'escrow' }));
    await expect(open().start(REQUEST)).rejects.toMatchObject({ code: 'CORRUPT_PROGRESS' });
    expect(() => parseOnRampProgress('{')).toThrow('invalid');
  });
});
