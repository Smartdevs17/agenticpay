import { describe, expect, it, vi } from 'vitest';
import {
  QUOTA_SNAPSHOT_FORMAT,
  QUOTA_SNAPSHOT_GENESIS_DIGEST,
  QuotaSnapshotAuditTrail,
  QuotaSnapshotError,
  appendQuotaSnapshot,
  canonicalQuotaSnapshot,
  createQuotaSnapshotMetrics,
  digestQuotaSnapshot,
  parseQuotaSnapshot,
  parseQuotaSnapshotAuditEntry,
  parseQuotaSnapshotInput,
  parseQuotaSnapshotKeyRing,
  verifyQuotaSnapshotAuditTrail,
  type QuotaSnapshotAuditEntry,
  type QuotaSnapshotEvent,
  type QuotaSnapshotInput,
  type QuotaSnapshotKeyRing,
} from './index';

const WEEK_START = '2026-02-02T00:00:00.000Z';
const RESETS_AT = '2026-02-09T00:00:00.000Z';
const CAPTURED_AT = Math.floor(Date.parse('2026-02-04T12:00:00.000Z') / 1000);
// Test-only key material, generated for this file; never used anywhere else.
const SECRET_A = btoa('a'.repeat(32));
const SECRET_B = btoa('b'.repeat(48));

function baseInput(overrides: Partial<QuotaSnapshotInput> = {}): QuotaSnapshotInput {
  return {
    tenantId: 'tenant-1',
    capturedAt: CAPTURED_AT,
    weekStart: WEEK_START,
    resetsAt: RESETS_AT,
    keys: [
      { keyId: 'key-b', cap: 100, used: 25, remaining: 75 },
      { keyId: 'key-a', cap: 10, used: 10, remaining: 0 },
    ],
    ...overrides,
  };
}

const ringA = () =>
  parseQuotaSnapshotKeyRing({
    QUOTA_SNAPSHOT_KEYS: `2026-q1:${SECRET_A}`,
    QUOTA_SNAPSHOT_ACTIVE_KID: '2026-q1',
  });

const ringRotating = () =>
  parseQuotaSnapshotKeyRing({
    QUOTA_SNAPSHOT_KEYS: `2026-q1:${SECRET_A},2026-q2:${SECRET_B}`,
    QUOTA_SNAPSHOT_ACTIVE_KID: '2026-q2',
  });

async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ name: 'QuotaSnapshotError', code });
}

async function makeChain(
  length: number,
  options: { ring?: QuotaSnapshotKeyRing; input?: QuotaSnapshotInput } = {},
): Promise<QuotaSnapshotAuditEntry[]> {
  const ring = options.ring ?? (await ringA());
  const input = options.input ?? baseInput();
  const entries: QuotaSnapshotAuditEntry[] = [];
  for (let index = 0; index < length; index += 1) {
    entries.push(
      await appendQuotaSnapshot(entries[index - 1] ?? null, {
        ...input,
        capturedAt: input.capturedAt + index * 60,
      }, ring),
    );
  }
  return entries;
}

describe('quota snapshot key ring', () => {
  it('parses kid:secret pairs and requires the active kid to be listed', async () => {
    const ring = await ringRotating();
    expect(ring.activeKid).toBe('2026-q2');
    expect([...ring.keys.keys()]).toEqual(['2026-q1', '2026-q2']);
  });

  it('fails closed on missing, short, duplicated or unparseable secrets without echoing them', async () => {
    await expectCode(parseQuotaSnapshotKeyRing({}), 'KEYRING_INVALID');
    await expectCode(
      parseQuotaSnapshotKeyRing({ QUOTA_SNAPSHOT_KEYS: `k:${SECRET_A}`, QUOTA_SNAPSHOT_ACTIVE_KID: 'other' }),
      'KEYRING_INVALID',
    );
    await expectCode(
      parseQuotaSnapshotKeyRing({ QUOTA_SNAPSHOT_KEYS: `k:${btoa('short')}`, QUOTA_SNAPSHOT_ACTIVE_KID: 'k' }),
      'KEYRING_INVALID',
    );
    await expectCode(
      parseQuotaSnapshotKeyRing({ QUOTA_SNAPSHOT_KEYS: `k:${SECRET_A},k:${SECRET_B}`, QUOTA_SNAPSHOT_ACTIVE_KID: 'k' }),
      'KEYRING_INVALID',
    );
    await expectCode(
      parseQuotaSnapshotKeyRing({ QUOTA_SNAPSHOT_KEYS: 'k:not base64!', QUOTA_SNAPSHOT_ACTIVE_KID: 'k' }),
      'KEYRING_INVALID',
    );
    await expectCode(
      parseQuotaSnapshotKeyRing({ QUOTA_SNAPSHOT_KEYS: SECRET_A, QUOTA_SNAPSHOT_ACTIVE_KID: 'k' }),
      'KEYRING_INVALID',
    );

    const error = await parseQuotaSnapshotKeyRing({
      QUOTA_SNAPSHOT_KEYS: `k:${btoa('short')}`,
      QUOTA_SNAPSHOT_ACTIVE_KID: 'k',
    }).catch((err: unknown) => err);
    expect(String((error as Error).message)).not.toContain(btoa('short'));
  });
});

describe('quota snapshot format', () => {
  it('canonicalises independent of key order and pins the field order', () => {
    const input = baseInput();
    const snapshot = parseQuotaSnapshot({
      format: QUOTA_SNAPSHOT_FORMAT,
      sequence: 0,
      ...input,
    });
    const reversed = {
      ...snapshot,
      keys: [...snapshot.keys].reverse(),
    };
    expect(canonicalQuotaSnapshot(reversed)).toBe(canonicalQuotaSnapshot(snapshot));
    expect(canonicalQuotaSnapshot(snapshot)).toBe(
      `{"format":"${QUOTA_SNAPSHOT_FORMAT}","tenantId":"tenant-1","sequence":0,"capturedAt":${CAPTURED_AT},` +
        `"weekStart":"${WEEK_START}","resetsAt":"${RESETS_AT}","keys":[` +
        '{"keyId":"key-a","cap":10,"used":10,"remaining":0},' +
        '{"keyId":"key-b","cap":100,"used":25,"remaining":75}]}',
    );
  });

  it('rejects duplicate keys, bad math and malformed payloads', () => {
    const duplicate = baseInput();
    duplicate.keys.push({ keyId: 'key-a', cap: 5, used: 0, remaining: 5 });
    expect(() => parseQuotaSnapshotInput(duplicate)).toThrow(expect.objectContaining({ code: 'DUPLICATE_KEY' }));

    const bad: unknown[] = [
      { ...baseInput(), keys: [] },
      { ...baseInput(), keys: [{ keyId: 'key-a', cap: 0, used: 0, remaining: 0 }] },
      { ...baseInput(), keys: [{ keyId: 'key-a', cap: 10, used: 11, remaining: -1 }] },
      { ...baseInput(), keys: [{ keyId: 'key-a', cap: 10, used: 4, remaining: 5 }] },
      { ...baseInput(), keys: [{ keyId: 'key-a', cap: 10, used: 4, remaining: 6, extra: true }] },
      { ...baseInput(), keys: [{ keyId: 'key-a', cap: 10.5, used: 1, remaining: 9.5 }] },
      { ...baseInput(), keys: [{ keyId: 'bad key', cap: 10, used: 1, remaining: 9 }] },
      { ...baseInput(), extra: 'unsigned' },
      { ...baseInput(), tenantId: '' },
      { ...baseInput(), capturedAt: 1.5 },
      { ...baseInput(), weekStart: '2026-02-02' },
      { ...baseInput(), weekStart: RESETS_AT, resetsAt: WEEK_START },
    ];
    for (const value of bad) {
      expect(() => parseQuotaSnapshotInput(value), JSON.stringify(value)).toThrow(QuotaSnapshotError);
    }

    for (const capturedAt of [
      Math.floor(Date.parse('2026-02-01T23:59:59.000Z') / 1000),
      Math.floor(Date.parse(RESETS_AT) / 1000),
    ]) {
      expect(() => parseQuotaSnapshotInput(baseInput({ capturedAt }))).toThrow(
        expect.objectContaining({ code: 'WINDOW_OUT_OF_RANGE' }),
      );
    }

    const valid = parseQuotaSnapshot({ format: QUOTA_SNAPSHOT_FORMAT, sequence: 0, ...baseInput() });
    expect(() => parseQuotaSnapshot({ ...valid, format: 'v2' })).toThrow(QuotaSnapshotError);
    expect(() => parseQuotaSnapshot({ ...valid, sequence: -1 })).toThrow(QuotaSnapshotError);
    expect(() => parseQuotaSnapshot({ ...valid, extra: 1 })).toThrow(QuotaSnapshotError);
    expect(() => parseQuotaSnapshotAuditEntry({ ...valid, extra: 1 })).toThrow(QuotaSnapshotError);
  });
});

describe('quota snapshot signing and audit chain', () => {
  it('signs and chains snapshots from genesis and verifies the head', async () => {
    const ring = await ringA();
    const metrics = createQuotaSnapshotMetrics();
    const events: QuotaSnapshotEvent[] = [];
    const input = baseInput();
    const entries: QuotaSnapshotAuditEntry[] = [];
    for (let index = 0; index < 3; index += 1) {
      entries.push(
        await appendQuotaSnapshot(
          entries[index - 1] ?? null,
          { ...input, capturedAt: input.capturedAt + index * 60 },
          ring,
          { metrics, onEvent: (event) => events.push(event) },
        ),
      );
    }

    expect(entries[0]).toMatchObject({
      previousDigest: QUOTA_SNAPSHOT_GENESIS_DIGEST,
      kid: '2026-q1',
      snapshot: { sequence: 0, format: QUOTA_SNAPSHOT_FORMAT },
    });
    expect(entries[2].previousDigest).toBe(entries[1].digest);
    expect(metrics).toEqual({ signed: 3, verified: 0, rejected: {} });
    expect(events[0]).toEqual({
      type: 'quota_snapshot.signed',
      tenantId: 'tenant-1',
      sequence: 0,
      capturedAt: CAPTURED_AT,
      kid: '2026-q1',
      keys: 2,
    });

    const verified = await verifyQuotaSnapshotAuditTrail(entries, ring, { metrics, onEvent: (event) => events.push(event) });
    expect(verified).toEqual({
      ok: true,
      entries: 3,
      headDigest: entries[2].digest,
      retiringKids: [],
    });
    expect(metrics.verified).toBe(1);
    expect(events[events.length - 1]).toEqual({
      type: 'quota_snapshot.verified',
      tenantId: 'tenant-1',
      entries: 3,
      headDigest: entries[2].digest,
      retiringKids: [],
    });
  });

  it('produces the same canonical snapshot and digest for differently ordered keys', async () => {
    const ring = await ringA();
    const input = baseInput();
    const shuffled = baseInput({ keys: [...input.keys].reverse() });
    const first = await appendQuotaSnapshot(null, input, ring);
    const second = await appendQuotaSnapshot(null, shuffled, ring);
    expect(canonicalQuotaSnapshot(first.snapshot)).toBe(canonicalQuotaSnapshot(second.snapshot));
    expect(first.digest).toBe(second.digest);
    expect(first.signature).toBe(second.signature);
    expect(await digestQuotaSnapshot(first.snapshot, QUOTA_SNAPSHOT_GENESIS_DIGEST)).toBe(first.digest);
  });

  it('detects edited, dropped, reordered, forged and revoked snapshots', async () => {
    const ring = await ringA();
    const entries = await makeChain(3, { ring });

    const edited = entries.map((entry) => ({
      ...entry,
      snapshot: {
        ...entry.snapshot,
        keys: entry.snapshot.keys.map((usage) =>
          usage.keyId === 'key-a' ? { ...usage, used: 9, remaining: 1 } : usage,
        ),
      },
    }));
    expect(await verifyQuotaSnapshotAuditTrail(edited, ring)).toMatchObject({
      ok: false,
      brokenAt: 0,
      code: 'DIGEST_MISMATCH',
    });

    expect(await verifyQuotaSnapshotAuditTrail([entries[0], entries[2]], ring)).toMatchObject({
      ok: false,
      brokenAt: 1,
      code: 'SEQUENCE_GAP',
    });
    expect(await verifyQuotaSnapshotAuditTrail([entries[1], entries[0], entries[2]], ring)).toMatchObject({
      ok: false,
      brokenAt: 0,
      code: 'SEQUENCE_GAP',
    });

    const brokenLink = [entries[0], { ...entries[1], previousDigest: 'f'.repeat(64) }, entries[2]];
    expect(await verifyQuotaSnapshotAuditTrail(brokenLink, ring)).toMatchObject({
      ok: false,
      brokenAt: 1,
      code: 'CHAIN_BROKEN',
    });

    const forged = entries.map((entry) => ({ ...entry }));
    forged[1].signature = 'ab'.repeat(32);
    expect(await verifyQuotaSnapshotAuditTrail(forged, ring)).toMatchObject({
      ok: false,
      brokenAt: 1,
      code: 'BAD_SIGNATURE',
    });

    const unknownKid = entries.map((entry, index) => (index === 1 ? { ...entry, kid: '2025-q4' } : entry));
    expect(await verifyQuotaSnapshotAuditTrail(unknownKid, ring)).toMatchObject({
      ok: false,
      brokenAt: 1,
      code: 'UNKNOWN_KID',
    });

    expect(
      await verifyQuotaSnapshotAuditTrail(entries, ring, { revokedKids: new Set(['2026-q1']) }),
    ).toMatchObject({ ok: false, brokenAt: 0, code: 'RETIRED_KID' });

    const malformed = entries.map((entry) => ({ ...entry }));
    (malformed[0] as unknown as Record<string, unknown>).extra = true;
    expect(await verifyQuotaSnapshotAuditTrail(malformed, ring)).toMatchObject({
      ok: false,
      brokenAt: 0,
      code: 'MALFORMED',
    });
  });

  it('enforces one tenant and non-decreasing capture times in the chain', async () => {
    const ring = await ringA();
    const entries = await makeChain(2, { ring });

    expect(
      await verifyQuotaSnapshotAuditTrail(entries, ring, { expectedTenantId: 'tenant-2' }),
    ).toMatchObject({ ok: false, brokenAt: 0, code: 'TENANT_MISMATCH' });

    const otherTenant = {
      ...entries[1],
      snapshot: { ...entries[1].snapshot, tenantId: 'tenant-2' },
    };
    expect(await verifyQuotaSnapshotAuditTrail([entries[0], otherTenant], ring)).toMatchObject({
      ok: false,
      brokenAt: 1,
      code: 'TENANT_MISMATCH',
    });

    const rolledBack = entries.map((entry, index) => ({
      ...entry,
      snapshot: index === 1 ? { ...entry.snapshot, capturedAt: entry.snapshot.capturedAt - 120 } : entry.snapshot,
    }));
    expect(await verifyQuotaSnapshotAuditTrail(rolledBack, ring)).toMatchObject({
      ok: false,
      brokenAt: 1,
      code: 'TIME_ROLLBACK',
    });

    await expectCode(
      appendQuotaSnapshot(entries[1], baseInput({ capturedAt: entries[1].snapshot.capturedAt - 1 }), ring),
      'TIME_ROLLBACK',
    );
    await expectCode(
      appendQuotaSnapshot(entries[1], baseInput({ tenantId: 'tenant-2' }), ring),
      'TENANT_MISMATCH',
    );
  });

  it('refuses to extend a tampered previous entry', async () => {
    const ring = await ringA();
    const entries = await makeChain(1, { ring });
    const tampered = {
      ...entries[0],
      snapshot: {
        ...entries[0].snapshot,
        keys: entries[0].snapshot.keys.map((usage) =>
          usage.keyId === 'key-a' ? { ...usage, used: 0, remaining: 10 } : usage,
        ),
      },
    };
    await expectCode(
      appendQuotaSnapshot(tampered, baseInput({ capturedAt: CAPTURED_AT + 120 }), ring),
      'DIGEST_MISMATCH',
    );
  });

  it('supports key rotation, retiring key warnings and revocation', async () => {
    const oldRing = await ringA();
    const oldEntries = await makeChain(1, { ring: oldRing });
    const rotating = await ringRotating();

    const duringRotation = await verifyQuotaSnapshotAuditTrail(oldEntries, rotating);
    expect(duringRotation).toMatchObject({ ok: true, entries: 1, retiringKids: ['2026-q1'] });

    const newEntry = await appendQuotaSnapshot(oldEntries[0], baseInput({ capturedAt: CAPTURED_AT + 120 }), rotating);
    expect(newEntry.kid).toBe('2026-q2');
    expect(await verifyQuotaSnapshotAuditTrail([...oldEntries, newEntry], rotating)).toMatchObject({
      ok: true,
      entries: 2,
      headDigest: newEntry.digest,
      retiringKids: ['2026-q1'],
    });

    const afterRotation = await parseQuotaSnapshotKeyRing({
      QUOTA_SNAPSHOT_KEYS: `2026-q2:${SECRET_B}`,
      QUOTA_SNAPSHOT_ACTIVE_KID: '2026-q2',
    });
    expect(await verifyQuotaSnapshotAuditTrail(oldEntries, afterRotation)).toMatchObject({
      ok: false,
      brokenAt: 0,
      code: 'UNKNOWN_KID',
    });
    expect(
      await verifyQuotaSnapshotAuditTrail([...oldEntries, newEntry], rotating, {
        revokedKids: new Set(['2026-q1']),
      }),
    ).toMatchObject({ ok: false, brokenAt: 0, code: 'RETIRED_KID' });
  });

  it('verifies a suffix from a stored anchor and refuses the wrong anchor', async () => {
    const ring = await ringA();
    const entries = await makeChain(3, { ring });
    const anchor = {
      digest: entries[0].digest,
      sequence: 0,
      capturedAt: entries[0].snapshot.capturedAt,
    };

    expect(await verifyQuotaSnapshotAuditTrail(entries.slice(1), ring, { anchor })).toMatchObject({
      ok: true,
      entries: 2,
      headDigest: entries[2].digest,
    });
    expect(await verifyQuotaSnapshotAuditTrail([], ring, { anchor })).toEqual({
      ok: true,
      entries: 0,
      headDigest: entries[0].digest,
      retiringKids: [],
    });
    expect(await verifyQuotaSnapshotAuditTrail(entries.slice(1), ring)).toMatchObject({
      ok: false,
      brokenAt: 0,
      code: 'SEQUENCE_GAP',
    });
    expect(
      await verifyQuotaSnapshotAuditTrail(entries.slice(1), ring, {
        anchor: { ...anchor, digest: 'f'.repeat(64) },
      }),
    ).toMatchObject({ ok: false, brokenAt: 0, code: 'CHAIN_BROKEN' });
    await expect(
      verifyQuotaSnapshotAuditTrail([], ring, { anchor: { digest: 'bad', sequence: 0 } }),
    ).rejects.toMatchObject({ name: 'QuotaSnapshotError', code: 'MALFORMED' });
  });

  it('records rejected attempts in metrics and events', async () => {
    const ring = await ringA();
    const metrics = createQuotaSnapshotMetrics();
    const events: QuotaSnapshotEvent[] = [];
    const observe = { metrics, onEvent: (event: QuotaSnapshotEvent) => events.push(event) };

    await expectCode(
      appendQuotaSnapshot(null, baseInput({ keys: [] }), ring, observe),
      'MALFORMED',
    );
    await expectCode(
      appendQuotaSnapshot(null, baseInput({ capturedAt: CAPTURED_AT + 14 * 24 * 3600 }), ring, observe),
      'WINDOW_OUT_OF_RANGE',
    );

    const entries = await makeChain(1, { ring });
    const forged = [{ ...entries[0], signature: 'ab'.repeat(32) }];
    const result = await verifyQuotaSnapshotAuditTrail(forged, ring, observe);
    expect(result).toMatchObject({ ok: false, code: 'BAD_SIGNATURE' });
    expect(metrics.rejected).toEqual({ MALFORMED: 1, WINDOW_OUT_OF_RANGE: 1, BAD_SIGNATURE: 1 });
    expect(events).toEqual([
      { type: 'quota_snapshot.rejected', code: 'MALFORMED', tenantId: 'tenant-1' },
      { type: 'quota_snapshot.rejected', code: 'WINDOW_OUT_OF_RANGE', tenantId: 'tenant-1' },
      { type: 'quota_snapshot.rejected', code: 'BAD_SIGNATURE', tenantId: 'tenant-1' },
    ]);
  });
});

describe('QuotaSnapshotAuditTrail', () => {
  it('serialises concurrent appends and verifies the trail', async () => {
    const ring = await ringA();
    const trail = new QuotaSnapshotAuditTrail({ ring, tenantId: 'tenant-1' });

    const appended = await Promise.all(
      [0, 1, 2, 3].map((index) =>
        trail.append({
          capturedAt: CAPTURED_AT + index * 60,
          weekStart: WEEK_START,
          resetsAt: RESETS_AT,
          keys: baseInput().keys,
        }),
      ),
    );

    expect(appended.map((entry) => entry.snapshot.sequence)).toEqual([0, 1, 2, 3]);
    expect(trail.entries().map((entry) => entry.snapshot.sequence)).toEqual([0, 1, 2, 3]);
    expect(trail.headDigest()).toBe(appended[3].digest);
    expect(await trail.verify()).toEqual({
      ok: true,
      entries: 4,
      headDigest: appended[3].digest,
      retiringKids: [],
    });
  });

  it('defaults capturedAt from the clock and logs through hooks', async () => {
    const ring = await ringA();
    const metrics = createQuotaSnapshotMetrics();
    const onEvent = vi.fn();
    const trail = new QuotaSnapshotAuditTrail({
      ring,
      tenantId: 'tenant-1',
      now: () => new Date(CAPTURED_AT * 1000),
      metrics,
      onEvent,
    });

    const entry = await trail.append({
      weekStart: WEEK_START,
      resetsAt: RESETS_AT,
      keys: baseInput().keys,
    });

    expect(entry.snapshot.capturedAt).toBe(CAPTURED_AT);
    expect(metrics.signed).toBe(1);
    expect(onEvent).toHaveBeenCalledWith({
      type: 'quota_snapshot.signed',
      tenantId: 'tenant-1',
      sequence: 0,
      capturedAt: CAPTURED_AT,
      kid: '2026-q1',
      keys: 2,
    });
  });

  it('does not advance the chain when signing or validation fails', async () => {
    const ring = await ringA();
    const trail = new QuotaSnapshotAuditTrail({ ring, tenantId: 'tenant-1' });

    const duplicate = baseInput();
    duplicate.keys.push({ keyId: 'key-a', cap: 1, used: 0, remaining: 1 });
    await expectCode(
      trail.append({
        capturedAt: CAPTURED_AT,
        weekStart: WEEK_START,
        resetsAt: RESETS_AT,
        keys: duplicate.keys,
      }),
      'DUPLICATE_KEY',
    );
    expect(trail.entries()).toEqual([]);
    expect(trail.headDigest()).toBe(QUOTA_SNAPSHOT_GENESIS_DIGEST);

    const entry = await trail.append({
      capturedAt: CAPTURED_AT + 60,
      weekStart: WEEK_START,
      resetsAt: RESETS_AT,
      keys: baseInput().keys,
    });
    expect(entry.snapshot.sequence).toBe(0);
    expect(await trail.verify()).toMatchObject({ ok: true, entries: 1 });

    const brokenRing: QuotaSnapshotKeyRing = { activeKid: 'missing', keys: new Map() };
    const brokenTrail = new QuotaSnapshotAuditTrail({ ring: brokenRing, tenantId: 'tenant-1' });
    await expectCode(
      brokenTrail.append({
        capturedAt: CAPTURED_AT,
        weekStart: WEEK_START,
        resetsAt: RESETS_AT,
        keys: baseInput().keys,
      }),
      'KEYRING_INVALID',
    );
    expect(brokenTrail.entries()).toEqual([]);
  });

  it('returns copies and refuses an invalid tenant', async () => {
    const ring = await ringA();
    expect(() => new QuotaSnapshotAuditTrail({ ring, tenantId: 'bad tenant' })).toThrow(QuotaSnapshotError);

    const trail = new QuotaSnapshotAuditTrail({ ring, tenantId: 'tenant-1' });
    await trail.append({
      capturedAt: CAPTURED_AT,
      weekStart: WEEK_START,
      resetsAt: RESETS_AT,
      keys: baseInput().keys,
    });
    const entries = trail.entries();
    entries[0].snapshot.keys[0].cap = 999;
    entries[0].snapshot.tenantId = 'tenant-x';
    expect(trail.entries()[0].snapshot.keys[0].cap).toBe(10);
    expect(trail.entries()[0].snapshot.tenantId).toBe('tenant-1');
    expect(await trail.verify()).toMatchObject({ ok: true });
  });
});
