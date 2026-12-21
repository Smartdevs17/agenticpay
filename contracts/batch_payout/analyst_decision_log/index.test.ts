import { describe, expect, it } from 'vitest';
import {
  ANALYST_DECISION_GENESIS_DIGEST,
  AnalystDecisionLogError,
  appendAnalystDecision,
  validateAnalystDecisionInput,
  verifyAnalystDecisionLog,
} from '../../receipt_chain/analyst_decision_log';
import { buildAnalystDecisionManifest, verifyAnalystDecisionManifest } from './index';

const NOW = 1_800_000_000;

function decisions() {
  return [
    { decisionId: 'd3', batchId: 'batch_1', itemId: 'item_2', analystId: 'ana_2', decision: 'reject' as const, reason: 'sanctions hit', at: NOW - 20 },
    { decisionId: 'd1', batchId: 'batch_1', itemId: 'item_1', analystId: 'ana_1', decision: 'hold' as const, at: NOW - 30 },
    { decisionId: 'd2', batchId: 'batch_1', itemId: 'item_1', analystId: 'ana_1', decision: 'approve' as const, at: NOW - 10 },
  ];
}

describe('analyst decision log', () => {
  it('chains entries and verifies them', async () => {
    const log = [];
    for (const decision of decisions().sort((a, b) => a.at - b.at)) {
      log.push(await appendAnalystDecision(log, decision));
    }
    expect(log.map((entry) => entry.seq)).toEqual([0, 1, 2]);
    expect(log[0].previousDigest).toBe(ANALYST_DECISION_GENESIS_DIGEST);
    expect(log[1].previousDigest).toBe(log[0].digest);
    await expect(verifyAnalystDecisionLog(log)).resolves.toEqual({ valid: true, checked: 3 });
  });

  it('detects edited, reordered and deleted entries', async () => {
    const log = [];
    for (const decision of decisions().sort((a, b) => a.at - b.at)) {
      log.push(await appendAnalystDecision(log, decision));
    }

    const edited = log.map((entry, index) => (index === 1 ? { ...entry, decision: 'release' as const } : entry));
    await expect(verifyAnalystDecisionLog(edited)).resolves.toMatchObject({ valid: false, reason: 'digest', brokenAt: 1 });

    const reordered = [log[1], log[0], log[2]];
    await expect(verifyAnalystDecisionLog(reordered)).resolves.toMatchObject({ valid: false, reason: 'sequence' });

    const deleted = [log[0], log[2]];
    await expect(verifyAnalystDecisionLog(deleted)).resolves.toMatchObject({ valid: false, reason: 'sequence' });

    const relinked = [log[0], { ...log[1], previousDigest: ANALYST_DECISION_GENESIS_DIGEST }];
    await expect(verifyAnalystDecisionLog(relinked)).resolves.toMatchObject({ valid: false, reason: 'link' });
  });

  it('rejects invalid and out of order decisions', async () => {
    expect(() => validateAnalystDecisionInput({ ...decisions()[0], decision: 'maybe' })).toThrow(AnalystDecisionLogError);
    expect(() => validateAnalystDecisionInput({ ...decisions()[0], reason: undefined })).toThrow(/reason/);
    expect(() => validateAnalystDecisionInput({ ...decisions()[0], analystId: '' })).toThrow(/analystId/);

    const first = await appendAnalystDecision([], { ...decisions()[1], decisionId: 'a', at: NOW });
    await expect(appendAnalystDecision([first], { ...decisions()[1], decisionId: 'b', at: NOW - 5 })).rejects.toThrow(/backwards/);
    await expect(appendAnalystDecision([first], { ...decisions()[1], decisionId: 'a', at: NOW })).rejects.toThrow(/already/);
  });
});

describe('analyst decision manifest', () => {
  it('rebases unordered decisions into one verified manifest', async () => {
    const events: string[] = [];
    const manifest = await buildAnalystDecisionManifest({
      batchId: 'batch_1',
      jobId: 'job_7',
      createdAt: NOW,
      decisions: decisions(),
      onEvent: (event) => events.push(event.type),
    });

    expect(manifest).toMatchObject({
      manifestVersion: 1,
      batchId: 'batch_1',
      jobId: 'job_7',
      summary: { items: 2, decisions: 3, approved: 1, rejected: 1, held: 0, released: 0 },
    });
    expect(manifest.log.map((entry) => entry.decisionId)).toEqual(['d1', 'd3', 'd2']);
    expect(manifest.items).toEqual([
      { itemId: 'item_1', finalDecision: 'approve', decidedBy: 'ana_1', decidedAt: NOW - 10, decisions: 2 },
      { itemId: 'item_2', finalDecision: 'reject', decidedBy: 'ana_2', decidedAt: NOW - 20, decisions: 1 },
    ]);
    expect(manifest.manifestDigest).toMatch(/^[0-9a-f]{64}$/);
    await expect(verifyAnalystDecisionManifest(manifest)).resolves.toEqual({ valid: true, reasons: [] });
    expect(events).toEqual(['analyst_decision_log.manifest_built']);
  });

  it('detects tampering with entries, items or the manifest digest', async () => {
    const manifest = await buildAnalystDecisionManifest({
      batchId: 'batch_1',
      jobId: 'job_7',
      createdAt: NOW,
      decisions: decisions(),
    });

    const tamperedLog = { ...manifest, log: manifest.log.map((entry, i) => (i === 0 ? { ...entry, decision: 'release' as const } : entry)) };
    const logCheck = await verifyAnalystDecisionManifest(tamperedLog);
    expect(logCheck.valid).toBe(false);
    expect(logCheck.reasons).toContain('chain_digest@0');

    const tamperedItems = {
      ...manifest,
      items: manifest.items.map((item, i) => (i === 0 ? { ...item, finalDecision: 'reject' as const } : item)),
    };
    const itemCheck = await verifyAnalystDecisionManifest(tamperedItems);
    expect(itemCheck.valid).toBe(false);
    expect(itemCheck.reasons.some((reason) => reason.startsWith('item_mismatch'))).toBe(true);

    const tamperedDigest = { ...manifest, manifestDigest: 'f'.repeat(64) };
    expect((await verifyAnalystDecisionManifest(tamperedDigest)).reasons).toContain('manifest_digest');
  });

  it('rejects mixed batches, duplicates and later decisions', async () => {
    const base = { batchId: 'batch_1', jobId: 'job_7', createdAt: NOW };
    await expect(buildAnalystDecisionManifest({ ...base, decisions: [] })).rejects.toThrow(/1-1000/);
    await expect(buildAnalystDecisionManifest({
      ...base,
      decisions: [{ ...decisions()[0], batchId: 'batch_2' }],
    })).rejects.toThrow(/another batch/);
    await expect(buildAnalystDecisionManifest({
      ...base,
      decisions: [decisions()[0], { ...decisions()[0], itemId: 'item_9' }],
    })).rejects.toThrow(/duplicated/);
    await expect(buildAnalystDecisionManifest({
      ...base,
      decisions: [{ ...decisions()[0], at: NOW + 1 }],
    })).rejects.toThrow(/later than the manifest/);
  });
});
