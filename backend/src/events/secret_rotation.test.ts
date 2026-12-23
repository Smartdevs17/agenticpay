import { describe, expect, it, vi } from 'vitest';
import {
  appendRotationReceipt,
  summarizeRotation,
  verifyRotationReceiptChain,
  type SecretRotationReceipt,
} from '../../../contracts/receipt_chain/secret_rotation/index.js';
import { SecretRotationService } from '../services/secret_rotation.js';
import {
  SecretRotationFanoutError,
  SecretTargetError,
  createSecretRotationFanout,
  type FanoutLog,
  type FanoutMetric,
  type FanoutSpan,
  type SecretDistributionTarget,
  type SecretRotationReceiptInput,
} from './secret_rotation.js';

const SECRET_ID = 'webhook:signing';
const NEW_SECRET = 'whsec_new_secret_material_for_tests';

type Plan = Array<'ok' | 'transient' | 'permanent'>;

function target(id: string, required: boolean, plan: Plan = ['ok'], uninstallPlan: Plan = ['ok']) {
  const installed = new Set<string>();
  const installs: string[] = [];
  const t: SecretDistributionTarget & { installed: Set<string>; installs: string[] } = {
    id,
    required,
    installed,
    installs,
    install: vi.fn(async ({ keyId, plaintext }) => {
      installs.push(plaintext);
      const step = plan.length > 1 ? plan.shift()! : plan[0];
      if (step === 'transient') throw new Error(`${id} timed out`);
      if (step === 'permanent') throw new SecretTargetError(`${id} rejected key format`, { retryable: false });
      installed.add(keyId);
    }),
    uninstall: vi.fn(async ({ keyId }) => {
      const step = uninstallPlan.length > 1 ? uninstallPlan.shift()! : uninstallPlan[0];
      if (step !== 'ok') throw new Error(`${id} uninstall failed`);
      installed.delete(keyId);
    }),
  };
  return t;
}

function setup(targets: SecretDistributionTarget[], options: { maxAttempts?: number } = {}) {
  let now = Date.parse('2026-12-20T10:00:00Z');
  const clock = () => new Date(now);
  const service = new SecretRotationService({ now: clock });
  service.registerSecret({ secretId: SECRET_ID, provider: 'stripe', initialPlaintext: 'whsec_old_secret_material' });
  const logs: FanoutLog[] = [];
  const metrics: FanoutMetric[] = [];
  const spans: FanoutSpan[] = [];
  const receipts: SecretRotationReceiptInput[] = [];
  const fanout = createSecretRotationFanout({
    service,
    targets,
    actor: 'system:rotation',
    maxAttempts: options.maxAttempts ?? 3,
    now: clock,
    receipts: (r) => {
      receipts.push(r);
    },
    observability: { onLog: (l) => logs.push(l), onMetric: (m) => metrics.push(m), onTrace: (s) => spans.push(s) },
  });
  return { service, fanout, logs, metrics, spans, receipts, advance: (ms: number) => (now += ms) };
}

const count = (metrics: FanoutMetric[], name: string, tags: Record<string, string>) =>
  metrics.filter((m) => m.name === name && Object.entries(tags).every(([k, v]) => m.tags[k] === v)).length;

describe('secret rotation fan-out', () => {
  it('commits once every target has the new key and drops the old one', async () => {
    const signer = target('webhook_signer', true);
    const gateway = target('api_gateway', true);
    const { fanout, service, spans, receipts } = setup([signer, gateway]);

    const result = await fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1', stagedPlaintext: NEW_SECRET, correlationId: 'corr-1' });

    expect(result.status).toBe('committed');
    expect(result.missingRequired).toEqual([]);
    expect(result.record.state).toBe('completed');
    expect(result.record.activeKey.keyId).toBe(result.keyId);
    expect(signer.installed.has(result.keyId)).toBe(true);
    expect(spans).toEqual([expect.objectContaining({ name: 'secret_rotation.fanout.rotate', status: 'ok', correlationId: 'corr-1' })]);
    expect(receipts.map((r) => r.action)).toEqual(['staged', 'installed', 'installed', 'committed']);
    expect(receipts[0].targets).toEqual([
      { targetId: 'webhook_signer', required: true },
      { targetId: 'api_gateway', required: true },
    ]);
    expect(service.getRecord(SECRET_ID)?.state).toBe('completed');
  });

  it('retries a transient install failure on the same target', async () => {
    const gateway = target('api_gateway', true, ['transient', 'transient', 'ok']);
    const { fanout, metrics } = setup([gateway]);

    const result = await fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1' });

    expect(result.status).toBe('committed');
    expect(result.targets[0]).toMatchObject({ status: 'installed', attempts: 3 });
    expect(count(metrics, 'secret_rotation.fanout.target_install', { outcome: 'failed' })).toBe(2);
  });

  it('stays dual-active with the old key trusted when a required target fails, then resumes only that target', async () => {
    const signer = target('webhook_signer', true);
    const gateway = target('api_gateway', true, ['transient', 'transient', 'transient', 'ok']);
    const { fanout, receipts } = setup([signer, gateway]);

    const partial = await fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1', stagedPlaintext: NEW_SECRET });

    expect(partial.status).toBe('partial');
    expect(partial.missingRequired).toEqual(['api_gateway']);
    expect(partial.record.state).toBe('dual_active');
    expect(partial.record.activeKey.keyId).not.toBe(partial.keyId);
    expect(partial.targets[1]).toMatchObject({ status: 'install_failed', attempts: 3, retryable: true, error: 'api_gateway timed out' });
    expect(fanout.status('rot_1')?.status).toBe('partial');

    const resumed = await fanout.resume('rot_1');

    expect(resumed.status).toBe('committed');
    expect(signer.install).toHaveBeenCalledTimes(1);
    expect(gateway.installs).toEqual([NEW_SECRET, NEW_SECRET, NEW_SECRET, NEW_SECRET]);
    expect(receipts.filter((r) => r.action === 'install_failed')).toHaveLength(3);
    await expect(fanout.resume('rot_1')).rejects.toMatchObject({ code: 'ROTATION_CLOSED' });
  });

  it('does not retry a permanent rejection', async () => {
    const gateway = target('api_gateway', true, ['permanent']);
    const { fanout } = setup([gateway], { maxAttempts: 5 });
    const result = await fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1' });
    expect(gateway.install).toHaveBeenCalledTimes(1);
    expect(result.targets[0]).toMatchObject({ status: 'install_failed', retryable: false });
    expect(result.status).toBe('partial');
  });

  it('commits with warnings when only an optional target misses the key', async () => {
    const analytics = target('analytics', false, ['transient']);
    const { fanout } = setup([target('webhook_signer', true), analytics], { maxAttempts: 1 });
    const result = await fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1' });
    expect(result.status).toBe('committed_with_warnings');
    expect(result.record.state).toBe('completed');
    expect(result.targets[1].status).toBe('install_failed');
  });

  it('aborts by uninstalling from targets that have the key and keeping the old key', async () => {
    const signer = target('webhook_signer', true);
    const gateway = target('api_gateway', true, ['permanent']);
    const { fanout, service, receipts } = setup([signer, gateway]);
    const before = service.getRecord(SECRET_ID)!.activeKey.keyId;

    const partial = await fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1' });
    const aborted = await fanout.abort('rot_1', 'gateway rejects new key format');

    expect(aborted.status).toBe('rolled_back');
    expect(signer.installed.has(partial.keyId)).toBe(false);
    expect(gateway.uninstall).not.toHaveBeenCalled();
    expect(aborted.record.state).toBe('rolled_back');
    expect(aborted.record.activeKey.keyId).toBe(before);
    expect(receipts.slice(-2).map((r) => r.action)).toEqual(['uninstalled', 'rolled_back']);
    await expect(fanout.abort('rot_1', 'again')).rejects.toMatchObject({ code: 'ROTATION_CLOSED' });

    // The secret can be rotated again afterwards.
    expect((await fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_2' })).status).toBe('partial');
  });

  it('reports rollback_incomplete when a target keeps the key, and finishes cleanup on resume', async () => {
    const signer = target('webhook_signer', true, ['ok'], ['transient', 'ok']);
    const gateway = target('api_gateway', true, ['permanent']);
    const { fanout, logs } = setup([signer, gateway]);

    await fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1' });
    const incomplete = await fanout.abort('rot_1', 'operator abort');

    expect(incomplete.status).toBe('rollback_incomplete');
    expect(incomplete.strandedTargets).toEqual(['webhook_signer']);
    expect(logs.some((l) => l.level === 'error' && l.event === 'secret_rotation.fanout.settled' && l.status === 'rollback_incomplete')).toBe(true);

    const cleaned = await fanout.resume('rot_1');
    expect(cleaned.status).toBe('rolled_back');
    expect(cleaned.strandedTargets).toEqual([]);
  });

  it('rolls back instead of committing when the overlap window expired before resume', async () => {
    const signer = target('webhook_signer', true);
    const gateway = target('api_gateway', true, ['transient', 'transient', 'transient', 'ok']);
    const { fanout, advance } = setup([signer, gateway]);

    await fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1', overlapMs: 60_000 });
    advance(61_000);
    const result = await fanout.resume('rot_1');

    expect(result.status).toBe('rolled_back');
    expect(result.record.state).toBe('rolled_back');
    expect(gateway.install).toHaveBeenCalledTimes(3);
    expect(signer.uninstall).toHaveBeenCalledTimes(1);
  });

  it('emits receipts that form a valid chain under the receipt contract', async () => {
    const gateway = target('api_gateway', true, ['transient', 'ok']);
    const analytics = target('analytics', false, ['permanent']);
    const { fanout, receipts } = setup([target('webhook_signer', true), gateway, analytics], { maxAttempts: 1 });
    expect((await fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1' })).status).toBe('partial');
    expect((await fanout.resume('rot_1')).status).toBe('committed_with_warnings');

    const chain: SecretRotationReceipt[] = [];
    for (const input of receipts) chain.push(await appendRotationReceipt(chain.at(-1) ?? null, input));
    await verifyRotationReceiptChain(chain);
    expect(summarizeRotation(chain, 'rot_1')).toMatchObject({ status: 'committed', missingRequired: [] });
  });

  it('never leaks secret material into logs, metrics, traces, receipts or reports', async () => {
    const { fanout, logs, metrics, spans, receipts } = setup([target('webhook_signer', true), target('api_gateway', true, ['transient'])], {
      maxAttempts: 1,
    });
    const report = await fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1', stagedPlaintext: NEW_SECRET });
    await fanout.abort('rot_1', 'cleanup');
    const everything = JSON.stringify({ logs, metrics, spans, receipts, report });
    expect(everything).not.toContain(NEW_SECRET);
    expect(receipts[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps rotating when observability or the receipt sink throws', async () => {
    const service = new SecretRotationService();
    service.registerSecret({ secretId: SECRET_ID, provider: 'stripe' });
    const metrics: FanoutMetric[] = [];
    const fanout = createSecretRotationFanout({
      service,
      targets: [target('webhook_signer', true)],
      actor: 'system:rotation',
      receipts: () => {
        throw new Error('ledger unavailable');
      },
      observability: {
        onLog: () => {
          throw new Error('log sink down');
        },
        onMetric: (m) => metrics.push(m),
      },
    });
    expect((await fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1' })).status).toBe('committed');
    expect(count(metrics, 'secret_rotation.fanout.receipt_failed', {})).toBe(3);
  });

  it('rejects bad configuration, duplicate and concurrent rotations', async () => {
    const service = new SecretRotationService();
    expect(() => createSecretRotationFanout({ service, targets: [], actor: 'a' })).toThrow(SecretRotationFanoutError);
    expect(() => createSecretRotationFanout({ service, targets: [target('opt', false)], actor: 'a' })).toThrow(/required/);
    expect(() => createSecretRotationFanout({ service, targets: [target('a', true), target('a', true)], actor: 'a' })).toThrow(/twice/);
    expect(() => createSecretRotationFanout({ service, targets: [target('Bad Id', true)], actor: 'a' })).toThrow(/invalid/);

    let release: () => void = () => {};
    const slow = target('webhook_signer', true);
    slow.install = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
    const { fanout } = setup([slow]);
    const first = fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1' });
    await vi.waitFor(() => expect(slow.install).toHaveBeenCalled());
    await expect(fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_2' })).rejects.toMatchObject({ code: 'ROTATION_IN_PROGRESS' });
    release();
    await first;
    await expect(fanout.rotate({ secretId: SECRET_ID, rotationId: 'rot_1' })).rejects.toMatchObject({ code: 'ROTATION_EXISTS' });
    await expect(fanout.resume('rot_missing')).rejects.toMatchObject({ code: 'ROTATION_NOT_FOUND' });
    await expect(fanout.rotate({ secretId: 'unknown:secret', rotationId: 'rot_9' })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(fanout.abort('rot_1', '')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});
