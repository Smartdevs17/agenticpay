import { describe, expect, it } from 'vitest';
import {
  MAX_OVERLAP_SECONDS,
  SecretRotationError,
  createSecretRotationService,
} from '../../services/secret_rotation.js';
import { createSecretRotationEvents } from './index.js';

const PEPPER = 'pepper-for-tests-only';
const OPS = { actorId: 'ops_1' };

async function setup() {
  const clock = { now: 1_000_000 };
  const lines: string[] = [];
  const events = createSecretRotationEvents((line) => lines.push(line));
  const service = createSecretRotationService({ pepper: PEPPER, events, now: () => clock.now });
  const { secret } = await service.register('webhook:signing', OPS.actorId);
  return { service, clock, lines, events, first: secret };
}

async function overlap(overlapSeconds = 60) {
  const context = await setup();
  const { secret } = await context.service.stage('webhook:signing', { ...OPS, rotationId: 'r1' });
  await context.service.promote('webhook:signing', { ...OPS, overlapSeconds });
  return { ...context, second: secret };
}

const NAME = 'webhook:signing';

describe('secret rotation transitions', () => {
  it('honours the old secret only inside the overlap window', async () => {
    const { service, clock, first, second } = await overlap();
    expect(await service.verify(NAME, second)).toBe('current');
    expect(await service.verify(NAME, first)).toBe('previous');
    clock.now += 60_000;
    expect(await service.verify(NAME, first)).toBeNull();
    expect(await service.complete(NAME, OPS)).toEqual({ state: 'active' });
    expect(await service.verify(NAME, second)).toBe('current');
  });

  it('does not honour a staged secret before promotion, and can abort it', async () => {
    const { service, first } = await setup();
    const { secret } = await service.stage(NAME, { ...OPS, rotationId: 'r1' });
    expect(await service.verify(NAME, secret)).toBeNull();
    expect(await service.verify(NAME, first)).toBe('current');
    await service.abort(NAME, OPS);
    await expect(service.stage(NAME, { ...OPS, rotationId: 'r1' })).rejects.toMatchObject({
      code: 'ROTATION_REPLAYED',
    });
  });

  it('refuses moves that are not in the table', async () => {
    const { service } = await setup();
    for (const move of [
      () => service.promote(NAME, OPS),
      () => service.complete(NAME, OPS),
      () => service.abort(NAME, OPS),
      () => service.rollback(NAME, OPS),
    ]) {
      await expect(move()).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    }
  });

  it('completes early only when forced with a reason', async () => {
    const { service, first } = await overlap();
    await expect(service.complete(NAME, OPS)).rejects.toMatchObject({ code: 'OVERLAP_ACTIVE' });
    await expect(service.complete(NAME, { ...OPS, force: true })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    await service.complete(NAME, { ...OPS, force: true, reason: 'leak' });
    expect(await service.verify(NAME, first)).toBeNull();
  });

  it('rolls back inside the window only', async () => {
    const open = await overlap();
    await open.service.rollback(NAME, OPS);
    expect(await open.service.verify(NAME, open.first)).toBe('current');
    expect(await open.service.verify(NAME, open.second)).toBeNull();

    const closed = await overlap();
    closed.clock.now += 60_000;
    await expect(closed.service.rollback(NAME, OPS)).rejects.toMatchObject({ code: 'OVERLAP_ENDED' });
  });

  it('revokes every version and stays revoked', async () => {
    const { service, first, second } = await overlap();
    await expect(service.revoke(NAME, { ...OPS, reason: ' ' })).rejects.toMatchObject({ code: 'REASON_REQUIRED' });
    await service.revoke(NAME, { ...OPS, reason: 'compromised' });
    expect(await service.verify(NAME, first)).toBeNull();
    expect(await service.verify(NAME, second)).toBeNull();
    await expect(service.stage(NAME, { ...OPS, rotationId: 'r2' })).rejects.toMatchObject({
      code: 'ILLEGAL_TRANSITION',
    });
  });

  it('bounds the overlap and allows only one of two concurrent stages', async () => {
    const { service } = await setup();
    const results = await Promise.allSettled([
      service.stage(NAME, { ...OPS, rotationId: 'a' }),
      service.stage(NAME, { ...OPS, rotationId: 'b' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    await expect(
      service.promote(NAME, { ...OPS, overlapSeconds: MAX_OVERLAP_SECONDS + 1 }),
    ).rejects.toMatchObject({ code: 'OVERLAP_OUT_OF_RANGE' });
  });

  it('rejects unknown or duplicate secrets and a short pepper', async () => {
    const { service } = await setup();
    await expect(service.abort('missing', OPS)).rejects.toMatchObject({ code: 'SECRET_NOT_FOUND' });
    await expect(service.register(NAME, 'ops_1')).rejects.toMatchObject({ code: 'SECRET_EXISTS' });
    expect(() => createSecretRotationService({ pepper: 'short' })).toThrow(SecretRotationError);
  });

  it('emits events without secret material', async () => {
    const { lines, events, first, second } = await overlap();
    expect(events.snapshot()).toMatchObject({ 'secret_rotation.staged': 1, 'secret_rotation.promoted': 1 });
    expect(lines.join('\n')).not.toContain(first);
    expect(lines.join('\n')).not.toContain(second);
  });
});
