import { describe, expect, it } from 'vitest';
import {
  GENESIS_RECEIPT_DIGEST,
  SecretRotationReceiptError,
  appendRotationReceipt,
  summarizeRotation,
  verifyRotationReceiptChain,
  type SecretRotationReceipt,
  type SecretRotationReceiptInput,
} from './index';

const NOW = 1_800_000_000;
const FINGERPRINT = 'ab'.repeat(32);
const BASE = { rotationId: 'rot_1', secretId: 'webhook:signing', keyId: 'key_2', fingerprint: FINGERPRINT };
const TARGETS = [
  { targetId: 'webhook_signer', required: true },
  { targetId: 'api_gateway', required: true },
  { targetId: 'analytics', required: false },
];

type Step = Omit<SecretRotationReceiptInput, 'rotationId' | 'secretId' | 'keyId' | 'fingerprint' | 'issuedAt'> &
  Partial<SecretRotationReceiptInput>;

async function chain(steps: Step[]): Promise<SecretRotationReceipt[]> {
  const receipts: SecretRotationReceipt[] = [];
  for (const [i, step] of steps.entries()) {
    receipts.push(await appendRotationReceipt(receipts.at(-1) ?? null, { ...BASE, issuedAt: NOW + i, ...step }));
  }
  return receipts;
}

const staged: Step = { action: 'staged', targets: TARGETS };
const install = (targetId: string, ok = true, reason?: string): Step => ({
  action: ok ? 'installed' : 'install_failed',
  targetId,
  ...(reason ? { reason } : {}),
});

describe('secret rotation receipt chain', () => {
  it('links receipts from the genesis digest and verifies an intact chain', async () => {
    const receipts = await chain([staged, install('webhook_signer'), install('api_gateway'), install('analytics'), { action: 'committed' }]);
    expect(receipts[0]).toMatchObject({ sequence: 0, previousDigest: GENESIS_RECEIPT_DIGEST });
    expect(receipts[1].previousDigest).toBe(receipts[0].digest);
    await expect(verifyRotationReceiptChain(receipts)).resolves.toBeUndefined();
    expect(summarizeRotation(receipts, 'rot_1')).toMatchObject({ status: 'committed', missingRequired: [] });
  });

  it('detects edited, removed and reordered receipts', async () => {
    const receipts = await chain([staged, install('webhook_signer', false, 'timeout'), install('webhook_signer')]);

    const edited = receipts.map((r) => ({ ...r }));
    edited[1].reason = 'ok';
    await expect(verifyRotationReceiptChain(edited)).rejects.toMatchObject({ code: 'CHAIN_BROKEN', index: 1 });

    await expect(verifyRotationReceiptChain([receipts[0], receipts[2]])).rejects.toMatchObject({ code: 'CHAIN_BROKEN', index: 1 });
    await expect(verifyRotationReceiptChain([receipts[1], receipts[0]])).rejects.toMatchObject({ code: 'CHAIN_BROKEN', index: 0 });
  });

  it('reports partial while a required target is missing, and the latest attempt wins', async () => {
    const receipts = await chain([
      staged,
      install('webhook_signer'),
      install('api_gateway', false, 'HTTP 503'),
      install('analytics', false, 'HTTP 500'),
    ]);
    const summary = summarizeRotation(receipts, 'rot_1')!;
    expect(summary.status).toBe('partial');
    expect(summary.missingRequired).toEqual(['api_gateway']);
    expect(summary.targets.find((t) => t.targetId === 'api_gateway')).toMatchObject({ state: 'install_failed', attempts: 1, reason: 'HTTP 503' });

    const retried = await chain([
      staged,
      install('webhook_signer'),
      install('api_gateway', false, 'HTTP 503'),
      install('analytics', false, 'HTTP 500'),
      install('api_gateway'),
      { action: 'committed' },
    ]);
    const done = summarizeRotation(retried, 'rot_1')!;
    expect(done.status).toBe('committed');
    expect(done.targets.find((t) => t.targetId === 'api_gateway')?.attempts).toBe(2);
    // An optional target may stay failed without blocking the commit.
    expect(done.targets.find((t) => t.targetId === 'analytics')?.state).toBe('install_failed');
  });

  it('refuses to commit while a required target lacks the key', async () => {
    const receipts = await chain([staged, install('webhook_signer'), install('api_gateway', false), { action: 'committed' }]);
    expect(() => summarizeRotation(receipts, 'rot_1')).toThrow(/required targets api_gateway are not installed/);
  });

  it('rolls back cleanly when every installed target is uninstalled', async () => {
    const receipts = await chain([
      staged,
      install('webhook_signer'),
      install('api_gateway', false),
      { action: 'uninstalled', targetId: 'webhook_signer', reason: 'aborted' },
      { action: 'rolled_back', reason: 'aborted' },
    ]);
    expect(summarizeRotation(receipts, 'rot_1')).toMatchObject({ status: 'rolled_back', strandedTargets: [] });
  });

  it('flags rollback_incomplete when a target keeps the new key', async () => {
    const receipts = await chain([
      staged,
      install('webhook_signer'),
      install('api_gateway'),
      { action: 'uninstalled', targetId: 'webhook_signer' },
      { action: 'uninstall_failed', targetId: 'api_gateway', reason: 'HTTP 503' },
      { action: 'rolled_back', reason: 'overlap expired' },
    ]);
    const summary = summarizeRotation(receipts, 'rot_1')!;
    expect(summary.status).toBe('rollback_incomplete');
    expect(summary.strandedTargets).toEqual(['api_gateway']);

    const cleaned = await chain([
      staged,
      install('webhook_signer'),
      install('api_gateway'),
      { action: 'uninstalled', targetId: 'webhook_signer' },
      { action: 'uninstall_failed', targetId: 'api_gateway' },
      { action: 'rolled_back' },
      { action: 'uninstalled', targetId: 'api_gateway', reason: 'manual cleanup' },
      { action: 'rolled_back' },
    ]);
    expect(summarizeRotation(cleaned, 'rot_1')?.status).toBe('rolled_back');
  });

  it('rejects illegal sequences', async () => {
    const cases: Step[][] = [
      [install('webhook_signer')],
      [staged, staged],
      [staged, install('unknown_target')],
      [staged, install('webhook_signer'), install('webhook_signer')],
      [staged, { action: 'uninstalled', targetId: 'webhook_signer' }],
      [staged, install('webhook_signer'), install('api_gateway'), { action: 'committed' }, { action: 'rolled_back' }],
      [staged, install('webhook_signer'), { action: 'uninstalled', targetId: 'webhook_signer' }, install('api_gateway')],
      [staged, { action: 'installed', targetId: 'webhook_signer', keyId: 'key_other' }],
    ];
    for (const steps of cases) {
      const receipts = await chain(steps);
      expect(() => summarizeRotation(receipts, 'rot_1')).toThrow(SecretRotationReceiptError);
    }
  });

  it('keeps rotations in one chain apart', async () => {
    const receipts = await chain([staged, { ...staged, rotationId: 'rot_2', keyId: 'key_3' }, install('webhook_signer')]);
    expect(summarizeRotation(receipts, 'rot_2')?.keyId).toBe('key_3');
    expect(summarizeRotation(receipts, 'rot_1')?.targets[0].state).toBe('installed');
    expect(summarizeRotation(receipts, 'rot_missing')).toBeNull();
  });

  it('validates receipt input and never accepts raw secrets as fingerprints', async () => {
    const bad: Array<Partial<SecretRotationReceiptInput>> = [
      { fingerprint: 'whsec_raw_secret_material' },
      { action: 'staged', targets: [] },
      { action: 'staged', targets: [{ targetId: 'a', required: false }] },
      { action: 'staged', targets: [TARGETS[0], TARGETS[0]] },
      { action: 'installed' },
      { action: 'committed', targetId: 'webhook_signer' },
      { action: 'installed', targetId: 'webhook_signer', targets: TARGETS },
      { action: 'installed', targetId: 'webhook_signer', reason: 'x'.repeat(201) },
      { action: 'installed', targetId: 'webhook_signer', attempt: 0 },
      { action: 'staged', targets: TARGETS, issuedAt: -1 },
    ];
    for (const override of bad) {
      await expect(
        appendRotationReceipt(null, { ...BASE, action: 'staged', targets: TARGETS, issuedAt: NOW, ...override } as SecretRotationReceiptInput),
      ).rejects.toMatchObject({ code: 'MALFORMED' });
    }
  });
});
