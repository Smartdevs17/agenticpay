import { describe, expect, it, vi } from 'vitest';
import { createEscrowReleaseEvents, type EscrowReleaseSpan } from '../../events/escrow_release.js';
import {
  ESCROW_RELEASE_HTTP_STATUS,
  EscrowReleaseError,
  RailError,
  createEscrowReleaseService,
  parseJurisdictionRoutingPolicy,
  resolveJurisdictionRule,
  type EscrowLedger,
  type PayoutRail,
  type ReleasableEscrow,
} from './index.js';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const DAY = 24 * 60 * 60;

const POLICY = [
  { jurisdiction: '*', rails: ['swift'], holdSeconds: 0 },
  { jurisdiction: 'US', rails: ['ach', 'swift'], withholdingBps: 2400 },
  { jurisdiction: 'US-CA', rails: ['ach', 'swift'], withholdingBps: 700, holdSeconds: 2 * DAY },
  { jurisdiction: 'DE', rails: ['sepa'], reviewAboveMinor: '1000000', approvalsRequired: 2, assets: ['EUR', 'USDC'] },
  { jurisdiction: 'KP', blocked: true },
];

type Behaviour = 'ok' | 'not_sent' | 'unknown' | 'rejected' | 'throw';

function rail(id: string, plan: Behaviour[] = ['ok']) {
  const pay = vi.fn(async ({ idempotencyKey }: { idempotencyKey: string }) => {
    const step = plan.length > 1 ? plan.shift()! : plan[0];
    if (step === 'not_sent') throw new RailError(`${id} is down`, 'not_sent');
    if (step === 'unknown') throw new RailError(`${id} timed out`, 'unknown');
    if (step === 'rejected') throw new RailError(`${id} rejected the account`, 'rejected');
    if (step === 'throw') throw new Error(`${id} socket reset`);
    return { reference: `${id}_${idempotencyKey}` };
  });
  return { id, pay } as PayoutRail & { pay: typeof pay };
}

function ledger(escrows: ReleasableEscrow[]) {
  const byId = new Map(escrows.map((e) => [e.id, { ...e }]));
  const l: EscrowLedger & { byId: typeof byId } = {
    byId,
    get: vi.fn(async (id: string) => {
      const escrow = byId.get(id);
      return escrow ? { ...escrow } : null;
    }),
    markReleased: vi.fn(async (id: string, release: { releaseId: string }) => {
      const escrow = byId.get(id)!;
      escrow.status = 'released';
      escrow.releaseId = release.releaseId;
    }),
  };
  return l;
}

const funded = (id: string, overrides: Partial<ReleasableEscrow> = {}): ReleasableEscrow => ({
  id,
  status: 'funded',
  amountMinor: '100000',
  asset: 'USDC',
  fundedAt: NOW - 3 * DAY * 1000,
  ...overrides,
});

function setup(options: { rails?: PayoutRail[]; escrows?: ReleasableEscrow[] } = {}) {
  let now = NOW;
  const lines: string[] = [];
  const spans: EscrowReleaseSpan[] = [];
  const events = createEscrowReleaseEvents({ write: (line) => lines.push(line), onTrace: (span) => spans.push(span) });
  const rails = options.rails ?? [rail('ach'), rail('swift'), rail('sepa')];
  const l = ledger(options.escrows ?? [funded('esc_1')]);
  const service = createEscrowReleaseService({
    policy: parseJurisdictionRoutingPolicy(POLICY),
    ledger: l,
    rails,
    events,
    now: () => now,
  });
  return {
    service,
    ledger: l,
    rails,
    events,
    spans,
    logs: () => lines.map((line) => JSON.parse(line)),
    advance: (ms: number) => (now += ms),
  };
}

const request = (jurisdiction: string, overrides: Record<string, unknown> = {}) => ({
  escrowId: 'esc_1',
  releaseId: 'rel_1',
  payee: { jurisdiction, accountRef: 'acct_secret_123' },
  ...overrides,
});

describe('jurisdiction routing policy', () => {
  it('resolves subdivision, then country, then default', () => {
    const policy = parseJurisdictionRoutingPolicy(POLICY);
    expect(resolveJurisdictionRule(policy, 'US-CA')?.jurisdiction).toBe('US-CA');
    expect(resolveJurisdictionRule(policy, 'US-NY')?.jurisdiction).toBe('US');
    expect(resolveJurisdictionRule(policy, 'BR')?.jurisdiction).toBe('*');
    expect(resolveJurisdictionRule(policy, 'KP')?.blocked).toBe(true);
    expect(resolveJurisdictionRule(parseJurisdictionRoutingPolicy([{ jurisdiction: 'US', rails: ['ach'] }]), 'FR')).toBeNull();
  });

  it('rejects invalid policies', () => {
    const bad: unknown[] = [
      [],
      [{ jurisdiction: 'usa', rails: ['ach'] }],
      [{ jurisdiction: 'US', rails: ['ach'] }, { jurisdiction: 'US', rails: ['ach'] }],
      [{ jurisdiction: 'US', rails: [] }],
      [{ jurisdiction: 'US', rails: ['ach', 'ach'] }],
      [{ jurisdiction: 'US', rails: ['ach'], withholdingBps: 10_001 }],
      [{ jurisdiction: 'US', rails: ['ach'], holdSeconds: -1 }],
      [{ jurisdiction: 'US', rails: ['ach'], reviewAboveMinor: '1.5' }],
      [{ jurisdiction: 'US', rails: ['ach'], approvalsRequired: 0 }],
      [{ jurisdiction: 'US', rails: ['ach'], assets: [] }],
    ];
    for (const policy of bad) expect(() => parseJurisdictionRoutingPolicy(policy)).toThrow(EscrowReleaseError);
  });

  it('refuses a policy that routes to a rail that is not configured', () => {
    expect(() =>
      createEscrowReleaseService({
        policy: parseJurisdictionRoutingPolicy([{ jurisdiction: '*', rails: ['wire'] }]),
        ledger: ledger([]),
        rails: [rail('ach')],
      }),
    ).toThrow(/unconfigured rail wire/);
  });
});

describe('escrow release', () => {
  it('releases through the first rail of the most specific rule, net of withholding', async () => {
    const { service, ledger: l, rails, events, spans, logs } = setup();

    const decision = await service.release(request('US-NY'), { correlationId: 'corr-1' });

    expect(decision).toMatchObject({
      status: 'released',
      matchedRule: 'US',
      rail: 'ach',
      railReference: 'ach_escrow_release:rel_1',
      amountMinor: '100000',
      withheldMinor: '24000',
      netMinor: '76000',
      escrowUpdated: true,
    });
    expect(decision).not.toHaveProperty('accountRef');
    expect(rails[0].pay).toHaveBeenCalledWith(expect.objectContaining({ amountMinor: '76000', asset: 'USDC' }));
    expect(l.markReleased).toHaveBeenCalledWith('esc_1', expect.objectContaining({ releaseId: 'rel_1', rail: 'ach' }));
    expect(events.snapshot()).toMatchObject({ 'escrow_release.released': 1, 'escrow_release.released.US-NY': 1 });
    expect(spans[0]).toMatchObject({ status: 'ok', attributes: { rail: 'ach', attempts: 1 } });
    expect(logs()[0]).toMatchObject({ service: 'escrow-release', event: 'escrow_release.released', correlationId: 'corr-1' });
    expect(JSON.stringify(logs())).not.toContain('acct_secret_123');
  });

  it('falls back to the default rule for unlisted jurisdictions', async () => {
    const { service } = setup();
    expect(await service.release(request('BR'))).toMatchObject({ status: 'released', matchedRule: '*', rail: 'swift', withheldMinor: '0' });
  });

  it('blocks sanctioned jurisdictions without falling through to the default', async () => {
    const { service, rails, ledger: l } = setup();
    const decision = await service.release(request('KP'));
    expect(decision).toMatchObject({ status: 'blocked', reason: 'jurisdiction_blocked', retryable: false, matchedRule: 'KP' });
    expect(rails.every((r) => (r.pay as ReturnType<typeof vi.fn>).mock.calls.length === 0)).toBe(true);
    expect(l.byId.get('esc_1')?.status).toBe('funded');
    // The decision is final for this releaseId.
    expect(await service.release(request('KP'))).toMatchObject({ status: 'blocked' });
  });

  it('fails closed when no rule matches and there is no default', async () => {
    const service = createEscrowReleaseService({
      policy: parseJurisdictionRoutingPolicy([{ jurisdiction: 'US', rails: ['ach'] }]),
      ledger: ledger([funded('esc_1')]),
      rails: [rail('ach')],
      events: createEscrowReleaseEvents({ write: () => {} }),
    });
    expect(await service.release(request('FR'))).toMatchObject({ status: 'blocked', reason: 'no_route' });
  });

  it('blocks assets the jurisdiction does not permit', async () => {
    const { service } = setup({ escrows: [funded('esc_1', { asset: 'BTC' })] });
    expect(await service.release(request('DE'))).toMatchObject({ status: 'blocked', reason: 'asset_not_permitted: BTC' });
  });

  it('holds a release until the jurisdiction hold period has passed', async () => {
    const { service, advance, rails } = setup({ escrows: [funded('esc_1', { fundedAt: NOW - DAY * 1000 })] });

    const held = await service.release(request('US-CA'));
    expect(held).toMatchObject({ status: 'held', reason: 'hold_period', releasableAt: NOW + DAY * 1000, retryable: true });
    expect(rails[0].pay).not.toHaveBeenCalled();

    advance(DAY * 1000);
    const released = await service.release(request('US-CA'));
    expect(released).toMatchObject({ status: 'released', matchedRule: 'US-CA', withheldMinor: '7000' });
    expect(released).not.toHaveProperty('releasableAt');
  });

  it('requires the configured number of distinct approvers above the review threshold', async () => {
    const { service } = setup({ escrows: [funded('esc_1', { amountMinor: '5000000', asset: 'EUR' })] });

    expect(await service.release(request('DE', { approvedBy: ['ops_1', 'ops_1'] }))).toMatchObject({
      status: 'review_required',
      reason: 'needs 2 approval(s), has 1',
    });
    expect(await service.release(request('DE', { approvedBy: ['ops_1', 'ops_2'] }))).toMatchObject({ status: 'released', rail: 'sepa' });
  });

  it('fails over to the next rail only when the payment was not sent', async () => {
    const ach = rail('ach', ['not_sent']);
    const swift = rail('swift');
    const { service, events } = setup({ rails: [ach, swift, rail('sepa')] });

    const decision = await service.release(request('US'));

    expect(decision).toMatchObject({ status: 'released', rail: 'swift', attempts: 2 });
    expect(events.snapshot()['escrow_release.rail_failover']).toBe(1);
  });

  it('pins the rail after an unknown outcome so a retry cannot pay twice over two rails', async () => {
    const ach = rail('ach', ['unknown', 'ok']);
    const swift = rail('swift');
    const { service } = setup({ rails: [ach, swift, rail('sepa')] });

    const failed = await service.release(request('US'));
    expect(failed).toMatchObject({ status: 'failed', pinnedRail: 'ach', retryable: true, reason: 'ach: ach timed out' });
    expect(swift.pay).not.toHaveBeenCalled();

    const retried = await service.release(request('US'));
    expect(retried).toMatchObject({ status: 'released', rail: 'ach' });
    expect(retried).not.toHaveProperty('pinnedRail');
    expect(ach.pay.mock.calls.map(([call]) => call.idempotencyKey)).toEqual(['escrow_release:rel_1', 'escrow_release:rel_1']);
    expect(swift.pay).not.toHaveBeenCalled();
  });

  it('treats a plain error as an unknown outcome', async () => {
    const { service } = setup({ rails: [rail('ach', ['throw']), rail('swift'), rail('sepa')] });
    expect(await service.release(request('US'))).toMatchObject({ status: 'failed', pinnedRail: 'ach' });
  });

  it('stops on a rejection and makes it final', async () => {
    const ach = rail('ach', ['rejected']);
    const { service } = setup({ rails: [ach, rail('swift'), rail('sepa')] });
    expect(await service.release(request('US'))).toMatchObject({ status: 'failed', retryable: false });
    expect(await service.release(request('US'))).toMatchObject({ status: 'failed', retryable: false });
    expect(ach.pay).toHaveBeenCalledTimes(1);
  });

  it('reports a retryable failure when every rail is down', async () => {
    const { service } = setup({ rails: [rail('ach', ['not_sent']), rail('swift', ['not_sent']), rail('sepa')] });
    expect(await service.release(request('US'))).toMatchObject({ status: 'failed', retryable: true, rail: 'swift' });
  });

  it('records the payout even if the escrow ledger update fails, and finishes it on retry', async () => {
    const { service, ledger: l, rails, events } = setup();
    (l.markReleased as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('db unavailable'));

    const first = await service.release(request('US'));
    expect(first).toMatchObject({ status: 'released', escrowUpdated: false });
    expect(events.snapshot()['escrow_release.failed']).toBe(1);

    const second = await service.release(request('US'));
    expect(second).toMatchObject({ status: 'released', escrowUpdated: true });
    expect(rails[0].pay).toHaveBeenCalledTimes(1);
    expect(l.byId.get('esc_1')?.status).toBe('released');
  });

  it('is idempotent per releaseId and refuses a second release of the same escrow', async () => {
    const { service, rails } = setup();
    const first = await service.release(request('US'));
    expect(await service.release(request('US'))).toEqual(first);
    expect(rails[0].pay).toHaveBeenCalledTimes(1);
    expect(await service.get('rel_1')).toEqual(first);

    await expect(service.release(request('US', { releaseId: 'rel_2' }))).rejects.toMatchObject({ code: 'ESCROW_NOT_RELEASABLE' });
    await expect(
      service.release(request('US', { payee: { jurisdiction: 'US', accountRef: 'other' } })),
    ).rejects.toMatchObject({ code: 'RELEASE_CONFLICT' });
  });

  it('rejects invalid input, unknown or unfunded escrows and concurrent releases', async () => {
    const { service, events } = setup({ escrows: [funded('esc_1'), funded('esc_2', { status: 'disputed' })] });
    await expect(service.release({ escrowId: 'esc_1' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(service.release(request('usa'))).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(service.release(request('US', { escrowId: 'esc_404' }))).rejects.toMatchObject({ code: 'ESCROW_NOT_FOUND' });
    await expect(service.release(request('US', { escrowId: 'esc_2', releaseId: 'rel_2' }))).rejects.toMatchObject({
      code: 'ESCROW_NOT_RELEASABLE',
    });
    expect(ESCROW_RELEASE_HTTP_STATUS.ESCROW_NOT_RELEASABLE).toBe(409);

    let unblock: () => void = () => {};
    const slow: PayoutRail = { id: 'ach', pay: () => new Promise((resolve) => (unblock = () => resolve({ reference: 'r' }))) };
    const busy = setup({ rails: [slow, rail('swift'), rail('sepa')] });
    // The escrow is marked in flight synchronously, before the rail is awaited.
    const first = busy.service.release(request('US'));
    await expect(busy.service.release(request('US', { releaseId: 'rel_9' }))).rejects.toMatchObject({ code: 'RELEASE_IN_PROGRESS' });
    unblock();
    expect((await first).status).toBe('released');
    expect(events.snapshot()['escrow_release.rejected']).toBe(4);
  });

  it('previews routing for a jurisdiction', () => {
    const { service } = setup();
    expect(service.route('US-CA')).toMatchObject({ rails: ['ach', 'swift'], holdSeconds: 2 * DAY });
    expect(() => service.route('nope')).toThrow(EscrowReleaseError);
  });
});
