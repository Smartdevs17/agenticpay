import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditService } from '../auditService.js';
import {
  ALLOWED_ESCROW_TRANSITIONS,
  ESCROW_TERMINAL_STATES,
  EscrowService,
  EscrowTransitionError,
  calculateRequiredQuorum,
  canTransitionEscrow,
  type CreateEscrowParams,
  type EscrowGuardRejectionLog,
  type EscrowStatus,
  type EscrowTransitionLog,
} from '../escrow.js';

const BASE_NOW = 1_700_000_000_000;
const DEADLINE = BASE_NOW + 30 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const ALL_STATES: EscrowStatus[] = [
  'pending',
  'funded',
  'disputed',
  'released',
  'refunded',
  'expired',
];

function makeCreateParams(overrides: Partial<CreateEscrowParams> = {}): CreateEscrowParams {
  return {
    projectId: 'proj-1',
    clientAddress: 'GCLIENT',
    freelancerAddress: 'GFREELANCER',
    arbitratorAddresses: ['GARB1', 'GARB2', 'GARB3'],
    amount: '150.50',
    asset: 'USDC',
    network: 'stellar',
    deadline: DEADLINE,
    ...overrides,
  };
}

function makeHarness(startTime = BASE_NOW) {
  let currentTime = startTime;
  const transitions: EscrowTransitionLog[] = [];
  const rejections: EscrowGuardRejectionLog[] = [];

  const service = new EscrowService({
    now: () => currentTime,
    onTransition: event => transitions.push(event),
    onGuardRejected: event => rejections.push(event),
  });

  return {
    service,
    transitions,
    rejections,
    advanceTo: (ts: number) => {
      currentTime = ts;
    },
    advanceBy: (ms: number) => {
      currentTime += ms;
    },
  };
}

async function moveToState(
  service: EscrowService,
  target: EscrowStatus,
  advanceTo: (ts: number) => void
) {
  const created = await service.createEscrow(makeCreateParams());
  if (target === 'pending') return created;

  if (target === 'expired') {
    advanceTo(DEADLINE);
    return (await service.expireEscrow(created.id))!;
  }

  const funded = (await service.fundEscrow(created.id, '0xtxhash'))!;
  if (target === 'funded') return funded;

  if (target === 'released') {
    return (await service.releaseEscrow(created.id, 'GCLIENT'))!;
  }

  const disputed = (await service.raiseDispute(created.id, 'GCLIENT'))!;
  if (target === 'disputed') return disputed;

  if (target === 'refunded') {
    return (await service.resolveDispute(created.id, {
      type: 'refund_to_client',
      approvedBy: ['GARB1', 'GARB2'],
    }))!;
  }

  throw new Error(`Unsupported target state: ${target}`);
}

describe('Escrow state machine & transition guards', () => {
  let auditSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    auditSpy = vi.spyOn(auditService, 'logAction').mockResolvedValue({} as never);
  });

  afterEach(() => {
    auditSpy.mockRestore();
  });

  describe('transition table and quorum math', () => {
    it('defines no outgoing transitions from terminal states', () => {
      for (const state of ALL_STATES) {
        if (ESCROW_TERMINAL_STATES.has(state)) {
          expect(ALLOWED_ESCROW_TRANSITIONS[state]).toEqual([]);
          for (const target of ALL_STATES) {
            expect(canTransitionEscrow(state, target)).toBe(false);
          }
        }
      }
    });

    it('matches the canonical Rust transition table', () => {
      expect(ALLOWED_ESCROW_TRANSITIONS).toEqual({
        pending: ['funded', 'expired'],
        funded: ['disputed', 'released', 'expired'],
        disputed: ['disputed', 'released', 'refunded'],
        released: [],
        refunded: [],
        expired: [],
      });
    });

    it('calculates 2/3 supermajority quorum and fails closed on empty set', () => {
      expect(calculateRequiredQuorum(1)).toBe(1);
      expect(calculateRequiredQuorum(2)).toBe(2);
      expect(calculateRequiredQuorum(3)).toBe(2);
      expect(calculateRequiredQuorum(4)).toBe(3);
      expect(calculateRequiredQuorum(5)).toBe(4);
      expect(() => calculateRequiredQuorum(0)).toThrow(EscrowTransitionError);
      expect(() => calculateRequiredQuorum(-1)).toThrow(EscrowTransitionError);
    });
  });

  describe('creation validation', () => {
    it('creates a normalized pending escrow with initial transition record', async () => {
      const { service, transitions } = makeHarness();
      const escrow = await service.createEscrow(
        makeCreateParams({
          clientAddress: ' GCLIENT ',
          amount: ' 250 ',
          arbitratorAddresses: [' GARB1 ', 'GARB2'],
        })
      );

      expect(escrow.status).toBe('pending');
      expect(escrow.clientAddress).toBe('GCLIENT');
      expect(escrow.amount).toBe('250');
      expect(escrow.arbitratorAddresses).toEqual(['GARB1', 'GARB2']);
      expect(escrow.transitions).toHaveLength(1);
      expect(escrow.transitions[0]).toMatchObject({
        from: null,
        to: 'pending',
        action: 'create',
        actor: 'GCLIENT',
      });
      expect(transitions).toHaveLength(1);
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'escrow.created',
          resource: 'escrow',
          resourceId: escrow.id,
          outcome: 'success',
        })
      );
    });

    it('rejects invalid creation inputs before storing state', async () => {
      const { service } = makeHarness();

      await expect(service.createEscrow(makeCreateParams({ projectId: '  ' }))).rejects.toMatchObject({
        code: 'ESCROW_EMPTY_VALUE',
      });
      await expect(
        service.createEscrow(
          makeCreateParams({ clientAddress: 'GSAME', freelancerAddress: 'GSAME' })
        )
      ).rejects.toMatchObject({ code: 'ESCROW_INVALID_PARTIES' });
      await expect(
        service.createEscrow(makeCreateParams({ arbitratorAddresses: [] }))
      ).rejects.toMatchObject({ code: 'ESCROW_INVALID_PARTIES' });
      await expect(
        service.createEscrow(makeCreateParams({ arbitratorAddresses: ['GCLIENT'] }))
      ).rejects.toMatchObject({ code: 'ESCROW_INVALID_PARTIES' });
      await expect(
        service.createEscrow(makeCreateParams({ arbitratorAddresses: ['GARB1', 'GARB1'] }))
      ).rejects.toMatchObject({ code: 'ESCROW_DUPLICATE_APPROVER' });
      await expect(service.createEscrow(makeCreateParams({ amount: '0' }))).rejects.toMatchObject({
        code: 'ESCROW_INVALID_AMOUNT',
      });
      await expect(service.createEscrow(makeCreateParams({ amount: '-5' }))).rejects.toMatchObject({
        code: 'ESCROW_INVALID_AMOUNT',
      });
      await expect(
        service.createEscrow(makeCreateParams({ amount: '0.000' }))
      ).rejects.toMatchObject({ code: 'ESCROW_INVALID_AMOUNT' });
      await expect(
        service.createEscrow(makeCreateParams({ deadline: BASE_NOW }))
      ).rejects.toMatchObject({ code: 'ESCROW_INVALID_DEADLINE' });

      expect(await service.listEscrows()).toHaveLength(0);
    });

    it('returns defensive clones so external mutation cannot corrupt state', async () => {
      const { service } = makeHarness();
      const escrow = await service.createEscrow(makeCreateParams());
      escrow.status = 'released';
      escrow.arbitratorAddresses.push('GMALLORY');

      const reloaded = await service.getEscrow(escrow.id);
      expect(reloaded?.status).toBe('pending');
      expect(reloaded?.arbitratorAddresses).toEqual(['GARB1', 'GARB2', 'GARB3']);
    });
  });

  describe('valid lifecycle paths', () => {
    it('returns null when escrow id does not exist', async () => {
      const { service } = makeHarness();
      expect(await service.fundEscrow('missing', '0x1')).toBeNull();
      expect(await service.releaseEscrow('missing', 'GCLIENT')).toBeNull();
      expect(await service.raiseDispute('missing', 'GCLIENT')).toBeNull();
      expect(
        await service.resolveDispute('missing', {
          type: 'release_to_freelancer',
          approvedBy: ['GARB1'],
        })
      ).toBeNull();
      expect(await service.appealDispute('missing', 'GAPPEAL')).toBeNull();
      expect(await service.timeoutRelease('missing')).toBeNull();
      expect(await service.expireEscrow('missing')).toBeNull();
    });

    it('supports direct release: pending -> funded -> released', async () => {
      const { service, transitions } = makeHarness();
      const created = await service.createEscrow(makeCreateParams());
      const funded = await service.fundEscrow(created.id, '0xfeed');
      expect(funded?.status).toBe('funded');
      expect(funded?.txHash).toBe('0xfeed');

      const released = await service.transition(created.id, {
        type: 'direct_release',
        approvedBy: 'GCLIENT',
      });
      expect(released?.status).toBe('released');
      expect(released?.release).toEqual({
        type: 'release_to_freelancer',
        approvedBy: ['GCLIENT'],
      });
      expect(released?.transitions.map(t => t.action)).toEqual([
        'create',
        'fund',
        'direct_release',
      ]);
      expect(transitions).toHaveLength(3);
    });

    it('supports dispute resolution for release, refund, and valid split', async () => {
      const h1 = makeHarness();
      const d1 = await moveToState(h1.service, 'disputed', h1.advanceTo);
      const r1 = await h1.service.resolveDispute(d1.id, {
        type: 'release_to_freelancer',
        approvedBy: ['GARB1', 'GARB2'],
      });
      expect(r1?.status).toBe('released');

      const h2 = makeHarness();
      const d2 = await moveToState(h2.service, 'disputed', h2.advanceTo);
      const r2 = await h2.service.resolveDispute(d2.id, {
        type: 'refund_to_client',
        approvedBy: ['GARB2', 'GARB3'],
      });
      expect(r2?.status).toBe('refunded');

      const h3 = makeHarness();
      const d3 = await moveToState(h3.service, 'disputed', h3.advanceTo);
      const r3 = await h3.service.resolveDispute(d3.id, {
        type: 'split',
        freelancerPercent: 65,
        clientPercent: 35,
        approvedBy: ['GARB1', 'GARB3'],
      });
      expect(r3?.status).toBe('released');
      expect(r3?.release).toEqual({
        type: 'split',
        freelancerPercent: 65,
        clientPercent: 35,
        approvedBy: ['GARB1', 'GARB3'],
      });
    });

    it('supports single appeal followed by resolution by the appeal target', async () => {
      const { service, advanceBy } = makeHarness();
      const disputed = await moveToState(service, 'disputed', () => undefined);

      advanceBy(2 * DAY_MS);
      const appealed = await service.appealDispute(disputed.id, 'GAPPEAL');
      expect(appealed?.status).toBe('disputed');
      expect(appealed?.appealTarget).toBe('GAPPEAL');
      expect(appealed?.arbitratorAddresses).toEqual(['GAPPEAL']);
      expect(appealed?.appealedAt).toBe(BASE_NOW + 2 * DAY_MS);

      const resolved = await service.resolveDispute(disputed.id, {
        type: 'refund_to_client',
        approvedBy: ['GAPPEAL'],
      });
      expect(resolved?.status).toBe('refunded');
    });

    it('supports timeout release and expiration at the exact deadline boundary', async () => {
      const h1 = makeHarness();
      const disputed = await moveToState(h1.service, 'disputed', h1.advanceTo);
      h1.advanceTo(DEADLINE);
      const timedOut = await h1.service.timeoutRelease(disputed.id);
      expect(timedOut?.status).toBe('released');
      expect(timedOut?.release?.approvedBy).toEqual(['system_timeout']);

      const h2 = makeHarness();
      const pending = await moveToState(h2.service, 'pending', h2.advanceTo);
      h2.advanceTo(DEADLINE);
      const expiredPending = await h2.service.expireEscrow(pending.id);
      expect(expiredPending?.status).toBe('expired');
      expect(expiredPending?.expiredAt).toBe(DEADLINE);

      const h3 = makeHarness();
      const funded = await moveToState(h3.service, 'funded', h3.advanceTo);
      h3.advanceTo(DEADLINE);
      const expiredFunded = await h3.service.expireEscrow(funded.id);
      expect(expiredFunded?.status).toBe('expired');
    });
  });

  describe('security guards and failure modes', () => {
    it('rejects duplicate approvers, unauthorized approvers, and quorum shortfall', async () => {
      const { service, rejections, advanceTo } = makeHarness();
      const disputed = await moveToState(service, 'disputed', advanceTo);

      await expect(
        service.resolveDispute(disputed.id, {
          type: 'release_to_freelancer',
          approvedBy: ['GARB1', 'GARB1'],
        })
      ).rejects.toMatchObject({ code: 'ESCROW_DUPLICATE_APPROVER', statusCode: 400 });

      await expect(
        service.resolveDispute(disputed.id, {
          type: 'release_to_freelancer',
          approvedBy: ['GARB1', 'GMALLORY'],
        })
      ).rejects.toMatchObject({ code: 'ESCROW_UNAUTHORIZED_APPROVER', statusCode: 403 });

      await expect(
        service.resolveDispute(disputed.id, {
          type: 'release_to_freelancer',
          approvedBy: ['GARB1'],
        })
      ).rejects.toMatchObject({ code: 'ESCROW_INSUFFICIENT_QUORUM', statusCode: 403 });

      expect(rejections).toHaveLength(3);
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'escrow.transition_rejected',
          outcome: 'failure',
          resourceId: disputed.id,
        })
      );
      expect((await service.getEscrow(disputed.id))?.status).toBe('disputed');
    });

    it('rejects split resolutions whose percentages do not sum to 100', async () => {
      const { service, advanceTo } = makeHarness();
      const disputed = await moveToState(service, 'disputed', advanceTo);

      await expect(
        service.resolveDispute(disputed.id, {
          type: 'split',
          freelancerPercent: 70,
          clientPercent: 40,
          approvedBy: ['GARB1', 'GARB2'],
        })
      ).rejects.toMatchObject({ code: 'ESCROW_INVALID_SPLIT', statusCode: 400 });

      await expect(
        service.resolveDispute(disputed.id, {
          type: 'split',
          freelancerPercent: 50,
          approvedBy: ['GARB1', 'GARB2'],
        })
      ).rejects.toMatchObject({ code: 'ESCROW_INVALID_SPLIT', statusCode: 400 });

      await expect(
        service.resolveDispute(disputed.id, {
          type: 'split',
          freelancerPercent: Number.NaN,
          clientPercent: 100,
          approvedBy: ['GARB1', 'GARB2'],
        })
      ).rejects.toMatchObject({ code: 'ESCROW_INVALID_SPLIT', statusCode: 400 });
    });

    it('rejects unauthorized dispute raisers and unauthorized direct releases', async () => {
      const { service, advanceTo } = makeHarness();
      const funded = await moveToState(service, 'funded', advanceTo);

      await expect(service.raiseDispute(funded.id, 'GSTRANGER')).rejects.toMatchObject({
        code: 'ESCROW_UNAUTHORIZED_ACTOR',
        statusCode: 403,
      });

      await expect(service.releaseEscrow(funded.id, 'GFREELANCER')).rejects.toMatchObject({
        code: 'ESCROW_UNAUTHORIZED_ACTOR',
        statusCode: 403,
      });
    });

    it('rejects double appeals, party appeal targets, and expired appeals', async () => {
      const { service, advanceBy } = makeHarness();
      const disputed = await moveToState(service, 'disputed', () => undefined);

      await expect(service.appealDispute(disputed.id, 'GCLIENT')).rejects.toMatchObject({
        code: 'ESCROW_INVALID_APPEAL_TARGET',
      });
      await expect(service.appealDispute(disputed.id, 'GFREELANCER')).rejects.toMatchObject({
        code: 'ESCROW_INVALID_APPEAL_TARGET',
      });

      await service.appealDispute(disputed.id, 'GAPPEAL');
      await expect(service.appealDispute(disputed.id, 'GAPPEAL2')).rejects.toMatchObject({
        code: 'ESCROW_ALREADY_APPEALED',
        statusCode: 409,
      });

      const h2 = makeHarness();
      const d2 = await moveToState(h2.service, 'disputed', () => undefined);
      advanceBy(0);
      h2.advanceTo(d2.appealDeadline! + 1);
      await expect(h2.service.appealDispute(d2.id, 'GAPPEAL')).rejects.toMatchObject({
        code: 'ESCROW_APPEAL_DEADLINE_PASSED',
        statusCode: 409,
      });
    });

    it('rejects premature timeout release and premature expiration', async () => {
      const { service, advanceTo } = makeHarness();
      const disputed = await moveToState(service, 'disputed', advanceTo);
      advanceTo(DEADLINE - 1);
      await expect(service.timeoutRelease(disputed.id)).rejects.toMatchObject({
        code: 'ESCROW_DEADLINE_NOT_REACHED',
      });

      const h2 = makeHarness();
      const pending = await moveToState(h2.service, 'pending', h2.advanceTo);
      h2.advanceTo(DEADLINE - 1);
      await expect(h2.service.expireEscrow(pending.id)).rejects.toMatchObject({
        code: 'ESCROW_DEADLINE_NOT_REACHED',
      });
    });

    it('rejects every disallowed (state, action) pair across all 6 states', async () => {
      for (const state of ALL_STATES) {
        const { service, advanceTo } = makeHarness();
        const escrow = await moveToState(service, state, advanceTo);
        const expectedCode = ESCROW_TERMINAL_STATES.has(state)
          ? 'ESCROW_TERMINAL_STATE'
          : 'ESCROW_INVALID_TRANSITION';

        if (state !== 'pending') {
          await expect(service.fundEscrow(escrow.id, '0xtx')).rejects.toMatchObject({
            code: expectedCode,
          });
        }
        if (state !== 'funded') {
          await expect(service.releaseEscrow(escrow.id, 'GCLIENT')).rejects.toMatchObject({
            code: expectedCode,
          });
          await expect(service.raiseDispute(escrow.id, 'GCLIENT')).rejects.toMatchObject({
            code: expectedCode,
          });
        }
        if (state !== 'disputed') {
          await expect(
            service.resolveDispute(escrow.id, {
              type: 'release_to_freelancer',
              approvedBy: ['GARB1', 'GARB2'],
            })
          ).rejects.toMatchObject({ code: expectedCode });
          await expect(service.appealDispute(escrow.id, 'GAPPEAL')).rejects.toMatchObject({
            code: expectedCode,
          });
          await expect(service.timeoutRelease(escrow.id)).rejects.toMatchObject({
            code: expectedCode,
          });
        }
        if (state !== 'pending' && state !== 'funded') {
          await expect(service.expireEscrow(escrow.id)).rejects.toMatchObject({
            code: expectedCode,
          });
        }
      }
    });
  });
});
