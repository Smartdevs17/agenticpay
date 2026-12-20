import { describe, expect, it } from 'vitest';
import {
  InMemoryOrgPolicySnapshotStore,
  MAX_ORG_POLICY_RULES,
  OrgPolicySnapshotError,
  OrgPolicySnapshotPersistenceError,
  OrgPolicySnapshotTracker,
  canonicalJson,
  computeOrgPolicySnapshotDigest,
  createOrgPolicySnapshotEvents,
  validateOrgPolicyDocument,
  verifyOrgPolicySnapshot,
  type OrgPolicySnapshotProgress,
  type OrgPolicySnapshotStore,
} from '../org_policy_snapshot';

const POLICY_1 = {
  version: 2,
  rules: [{ id: 'limit', kind: 'max_amount', value: 1000 }],
} as const;

const POLICY_2 = {
  version: 1,
  rules: [
    { id: 'geo', kind: 'allowed_countries', countries: ['DE', 'FR'] },
    { id: 'cap', kind: 'daily_limit', value: 50 },
  ],
} as const;

function expectCode(action: () => Promise<unknown> | unknown, code: string): Promise<OrgPolicySnapshotError> {
  return Promise.resolve()
    .then(action)
    .then(
      () => {
        throw new Error(`expected OrgPolicySnapshotError(${code})`);
      },
      (error: unknown) => {
        expect(error).toBeInstanceOf(OrgPolicySnapshotError);
        expect((error as OrgPolicySnapshotError).code).toBe(code);
        return error as OrgPolicySnapshotError;
      },
    );
}

function setup(options: { now?: () => number; resumeWindowSeconds?: number; maxConflictRetries?: number } = {}) {
  let nowMs = 1_000_000;
  const lines: string[] = [];
  const events = createOrgPolicySnapshotEvents((line) => lines.push(line));
  const store = new InMemoryOrgPolicySnapshotStore();
  const tracker = new OrgPolicySnapshotTracker(store, {
    now: options.now ?? (() => nowMs),
    events,
    resumeWindowSeconds: options.resumeWindowSeconds ?? 60,
    maxConflictRetries: options.maxConflictRetries,
  });
  return {
    tracker,
    store,
    events,
    lines,
    advance: (seconds: number) => {
      nowMs += seconds * 1000;
    },
    setNow: (seconds: number) => {
      nowMs = seconds * 1000;
    },
  };
}

const START = {
  snapshotId: 'snap_1',
  organizationId: 'org_1',
  requiredSubjects: ['agent_1', 'agent_2'],
};

describe('org policy snapshot canonicalization and validation', () => {
  it('produces a stable cross-language digest vector and canonical JSON', () => {
    expect(canonicalJson({ b: 1, a: [true, null, 'x'] })).toBe('{"a":[true,null,"x"],"b":1}');
    const validated = validateOrgPolicyDocument(POLICY_1);
    expect(validated.version).toBe(2);
    expect(validated.digest).toBe('3d36d2673af998ebfa5c555f0c4f050cec9c2a89574c998204063d814f638df2');
    expect(validated.policy).toEqual(POLICY_1);

    // Keep this vector identical to ml-service/tests/test_org_policy_snapshot.py.
    expect(
      computeOrgPolicySnapshotDigest({
        snapshotId: 'snap_cross_lang',
        organizationId: 'org_demo',
        entries: [
          {
            subjectId: 'agent_1',
            policyVersion: validated.version,
            policyDigest: validated.digest,
            policy: validated.policy,
          },
        ],
      }),
    ).toBe('94f439700a8dab9b622cb4f65f0ecbe59e57e165acf087a4d841dd54d10977ef');
  });

  it('rejects unsupported canonical JSON values and invalid policy documents', () => {
    expect(() => canonicalJson({ amount: 1.5 })).toThrow(OrgPolicySnapshotError);
    expect(() => canonicalJson({ amount: Number.MAX_SAFE_INTEGER + 1 })).toThrow(OrgPolicySnapshotError);
    expect(() => canonicalJson({ value: undefined })).toThrow(OrgPolicySnapshotError);
    expect(() => canonicalJson({ value: 1n })).toThrow(OrgPolicySnapshotError);
    expect(() => canonicalJson({ value: new Map() })).toThrow(OrgPolicySnapshotError);
    expect(() => canonicalJson(null, '$', 17)).toThrow(/nesting depth/);

    const invalid: unknown[] = [
      null,
      [],
      { rules: [] },
      { version: 0, rules: [] },
      { version: 1.5, rules: [] },
      { version: 1, rules: 'nope' },
      { version: 1, rules: Array.from({ length: MAX_ORG_POLICY_RULES + 1 }, (_, i) => ({ id: `r${i}`, kind: 'cap' })) },
      { version: 1, rules: [null] },
      { version: 1, rules: [{ id: 'bad id', kind: 'cap' }] },
      { version: 1, rules: [{ id: 'dup', kind: 'cap' }, { id: 'dup', kind: 'cap' }] },
      { version: 1, rules: [{ id: 'r1', kind: '   ' }] },
      { version: 1, rules: [{ id: 'r1', kind: 'k'.repeat(65) }] },
      { version: 1, rules: [{ id: 'r1', kind: 'cap', value: 2.5 }] },
      { version: 1, rules: [{ id: 'r1', kind: 'cap', note: 'x'.repeat(70_000) }] },
    ];
    for (const policy of invalid) {
      expect(() => validateOrgPolicyDocument(policy)).toThrow(OrgPolicySnapshotError);
    }
  });
});

describe('org policy snapshot lifecycle and resumability', () => {
  it('records ordered policies, accepts replays, refuses incomplete completion and seals a verified snapshot', async () => {
    const { tracker, events, lines } = setup();
    const started = await tracker.start(START);
    expect(started).toMatchObject({
      snapshotId: 'snap_1',
      organizationId: 'org_1',
      status: 'collecting',
      nextSequence: 1,
      total: 2,
      collected: [],
      missing: ['agent_1', 'agent_2'],
      ready: false,
      version: 1,
      snapshotDigest: null,
    });
    expect(Object.isFrozen(started)).toBe(true);
    expect(Object.isFrozen(started.collected)).toBe(true);
    expect(Object.isFrozen(started.missing)).toBe(true);

    const first = await tracker.recordPolicy('snap_1', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: POLICY_1,
      recordedBy: 'ops_1',
    });
    expect(first.duplicate).toBe(false);
    expect(first.checkpoint).toMatchObject({
      nextSequence: 2,
      collected: ['agent_1'],
      missing: ['agent_2'],
      ready: false,
      version: 2,
    });

    const replay = await tracker.recordPolicy('snap_1', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: { rules: [{ value: 1000, kind: 'max_amount', id: 'limit' }], version: 2 },
      recordedBy: 'ops_1',
    });
    expect(replay.duplicate).toBe(true);
    expect(replay.checkpoint.version).toBe(2);

    const incomplete = await expectCode(() => tracker.complete('snap_1'), 'INCOMPLETE');
    expect(incomplete.details).toEqual({ missing: ['agent_2'], nextSequence: 2 });

    const second = await tracker.recordPolicy('snap_1', {
      sequence: 2,
      subjectId: 'agent_2',
      policy: POLICY_2,
      recordedBy: 'ops_2',
    });
    expect(second.checkpoint).toMatchObject({ ready: true, missing: [], nextSequence: 3, collected: ['agent_1', 'agent_2'] });

    const completed = await tracker.complete('snap_1');
    expect(completed.alreadyCompleted).toBe(false);
    expect(completed.checkpoint).toMatchObject({ status: 'complete', ready: true, version: 4 });
    expect(completed.snapshot.schemaVersion).toBe(1);
    expect(completed.snapshot.snapshotId).toBe('snap_1');
    expect(completed.snapshot.entries.map((entry) => entry.subjectId)).toEqual(['agent_1', 'agent_2']);
    expect(verifyOrgPolicySnapshot(completed.snapshot)).toEqual({ valid: true, reasons: [], entries: 2 });
    expect(Object.isFrozen(completed.snapshot)).toBe(true);
    expect(Object.isFrozen(completed.snapshot.entries)).toBe(true);
    expect(Object.isFrozen(completed.snapshot.entries[0])).toBe(true);

    const retried = await tracker.complete('snap_1');
    expect(retried.alreadyCompleted).toBe(true);
    expect(retried.snapshot).toEqual(completed.snapshot);

    // A late retry of a recorded entry still succeeds after the snapshot closed.
    const lateReplay = await tracker.recordPolicy('snap_1', {
      sequence: 2,
      subjectId: 'agent_2',
      policy: POLICY_2,
      recordedBy: 'ops_2',
    });
    expect(lateReplay.duplicate).toBe(true);
    expect(lateReplay.checkpoint.status).toBe('complete');

    expect(events.snapshot()).toMatchObject({
      'org_policy_snapshot.started': 1,
      'org_policy_snapshot.entry_recorded': 2,
      'org_policy_snapshot.entry_duplicate': 2,
      'org_policy_snapshot.rejected.incomplete': 1,
      'org_policy_snapshot.completed': 1,
    });
    expect(lines).toHaveLength(7);
    expect(lines.every((line) => JSON.parse(line).service === 'org-policy-snapshot')).toBe(true);
    expect(lines.some((line) => line.includes('allowed_countries'))).toBe(false);
    expect(lines.some((line) => line.includes('max_amount'))).toBe(false);
  });

  it('resumes from persisted progress without restarting the capture', async () => {
    const { tracker, store, events, lines } = setup();
    await tracker.start(START);
    await tracker.recordPolicy('snap_1', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: POLICY_1,
      recordedBy: 'ops_1',
    });

    const restarted = new OrgPolicySnapshotTracker(store, {
      now: () => 1_010_000,
      events: createOrgPolicySnapshotEvents((line) => lines.push(line)),
      resumeWindowSeconds: 60,
    });
    const continued = await restarted.start(START);
    expect(continued).toMatchObject({ nextSequence: 2, collected: ['agent_1'], missing: ['agent_2'], version: 2 });

    const resumed = await restarted.resume('snap_1');
    expect(resumed).toMatchObject({ nextSequence: 2, snapshotId: 'snap_1' });

    const changed = await expectCode(
      () => restarted.start({ ...START, requiredSubjects: ['agent_2', 'agent_1'] }),
      'SNAPSHOT_EXISTS',
    );
    expect(changed.details).toEqual({});

    await expectCode(
      () => restarted.start({ ...START, organizationId: 'org_2' }),
      'SNAPSHOT_EXISTS',
    );
    expect(await restarted.checkpoint('missing_snapshot')).toBeNull();
    await expectCode(() => restarted.resume('missing_snapshot'), 'SNAPSHOT_NOT_FOUND');

    await restarted.recordPolicy('snap_1', {
      sequence: 2,
      subjectId: 'agent_2',
      policy: POLICY_2,
      recordedBy: 'ops_2',
    });
    const completed = await restarted.complete('snap_1');
    expect(verifyOrgPolicySnapshot(completed.snapshot).valid).toBe(true);
    const resumedEvents = lines
      .map((line) => JSON.parse(line) as { event?: string })
      .filter((event) => event.event === 'org_policy_snapshot.resumed');
    expect(resumedEvents).toHaveLength(2);
    expect(events.snapshot()['org_policy_snapshot.resumed']).toBeUndefined();
  });

  it('refuses out-of-order, mismatched, conflicting and invalid entries without changing progress', async () => {
    const { tracker, events } = setup();
    await expectCode(() => tracker.recordPolicy('snap_1', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: POLICY_1,
      recordedBy: 'ops_1',
    }), 'SNAPSHOT_NOT_FOUND');

    await tracker.start(START);
    await expectCode(() => tracker.recordPolicy('snap_1', {
      sequence: 2,
      subjectId: 'agent_2',
      policy: POLICY_2,
      recordedBy: 'ops_2',
    }), 'OUT_OF_ORDER');
    const mismatch = await expectCode(() => tracker.recordPolicy('snap_1', {
      sequence: 1,
      subjectId: 'agent_2',
      policy: POLICY_2,
      recordedBy: 'ops_2',
    }), 'SUBJECT_MISMATCH');
    expect(mismatch.details).toEqual({ expectedSubject: 'agent_1', nextSequence: 1 });

    await tracker.recordPolicy('snap_1', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: POLICY_1,
      recordedBy: 'ops_1',
    });
    const conflict = await expectCode(() => tracker.recordPolicy('snap_1', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: POLICY_2,
      recordedBy: 'ops_1',
    }), 'ENTRY_CONFLICT');
    expect(conflict.details).toEqual({ sequence: 1, nextSequence: 2 });
    await expectCode(() => tracker.recordPolicy('snap_1', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: POLICY_1,
      recordedBy: 'ops_2',
    }), 'ENTRY_CONFLICT');

    const invalidEntries: unknown[] = [
      null,
      { sequence: 0, subjectId: 'agent_1', policy: POLICY_1, recordedBy: 'ops_1' },
      { sequence: 1.5, subjectId: 'agent_1', policy: POLICY_1, recordedBy: 'ops_1' },
      { sequence: 2, subjectId: 'bad id', policy: POLICY_1, recordedBy: 'ops_1' },
      { sequence: 2, subjectId: 'agent_2', policy: POLICY_1, recordedBy: '' },
      { sequence: 2, subjectId: 'agent_2', policy: { version: 1, rules: [{ id: 'r', kind: '' }] }, recordedBy: 'ops_1' },
    ];
    for (const invalid of invalidEntries) {
      await expectCode(() => tracker.recordPolicy('snap_1', invalid), 'INVALID_ENTRY');
    }

    const checkpoint = await tracker.checkpoint('snap_1');
    expect(checkpoint).toMatchObject({ nextSequence: 2, version: 2, ready: false });
    expect(events.snapshot()).toMatchObject({
      'org_policy_snapshot.rejected.out_of_order': 1,
      'org_policy_snapshot.rejected.subject_mismatch': 1,
      'org_policy_snapshot.rejected.entry_conflict': 2,
      'org_policy_snapshot.rejected.invalid_entry': invalidEntries.length,
    });

    await tracker.recordPolicy('snap_1', {
      sequence: 2,
      subjectId: 'agent_2',
      policy: POLICY_2,
      recordedBy: 'ops_2',
    });
    await tracker.complete('snap_1');
    const closed = await expectCode(() => tracker.recordPolicy('snap_1', {
      sequence: 3,
      subjectId: 'agent_3',
      policy: POLICY_1,
      recordedBy: 'ops_1',
    }), 'SNAPSHOT_CLOSED');
    expect(closed.code).toBe('SNAPSHOT_CLOSED');
  });

  it('refuses new entries once a snapshot completed and validates start inputs', async () => {
    const { tracker, events } = setup();
    const invalidStarts: unknown[] = [
      null,
      { snapshotId: '', organizationId: 'org_1', requiredSubjects: ['a'] },
      { snapshotId: 'snap_1', organizationId: 'bad org', requiredSubjects: ['a'] },
      { snapshotId: 'snap_1', organizationId: 'org_1', requiredSubjects: [] },
      { snapshotId: 'snap_1', organizationId: 'org_1', requiredSubjects: ['a', 'a'] },
      { snapshotId: 'snap_1', organizationId: 'org_1', requiredSubjects: ['bad id'] },
      { snapshotId: 'snap_1', organizationId: 'org_1', requiredSubjects: Array.from({ length: 501 }, (_, i) => `s${i}`) },
    ];
    for (const input of invalidStarts) {
      await expectCode(() => tracker.start(input), 'INVALID_SNAPSHOT');
    }
    await expectCode(() => tracker.checkpoint('bad id'), 'INVALID_SNAPSHOT');
    await expectCode(() => tracker.resume('bad id'), 'INVALID_SNAPSHOT');
    await expectCode(() => tracker.complete('bad id'), 'INVALID_SNAPSHOT');
    await expectCode(() => tracker.complete('unknown'), 'SNAPSHOT_NOT_FOUND');

    await tracker.start(START);
    // Add an extra subject through a fresh snapshot so the closed path is reachable.
    await tracker.start({ snapshotId: 'snap_2', organizationId: 'org_1', requiredSubjects: ['agent_1'] });
    await tracker.recordPolicy('snap_2', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: POLICY_1,
      recordedBy: 'ops_1',
    });
    await tracker.complete('snap_2');
    await expectCode(() => tracker.recordPolicy('snap_2', {
      sequence: 2,
      subjectId: 'agent_2',
      policy: POLICY_2,
      recordedBy: 'ops_2',
    }), 'SNAPSHOT_CLOSED');
    expect(events.snapshot()['org_policy_snapshot.rejected.snapshot_closed']).toBe(1);
  });

  it('expires resumable progress after the resume window and abandons it once', async () => {
    const { tracker, events, setNow } = setup({ resumeWindowSeconds: 30 });
    setNow(100);
    const started = await tracker.start(START);
    expect(started.resumableUntil).toBe(130);

    setNow(130);
    expect((await tracker.resume('snap_1')).status).toBe('collecting');

    setNow(131);
    const expired = await tracker.checkpoint('snap_1');
    expect(expired).toMatchObject({ status: 'abandoned', ready: false });
    expect(events.snapshot()['org_policy_snapshot.abandoned']).toBe(1);
    expect((await tracker.resume('snap_1')).status).toBe('abandoned');
    await expectCode(() => tracker.recordPolicy('snap_1', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: POLICY_1,
      recordedBy: 'ops_1',
    }), 'SNAPSHOT_EXPIRED');
    await expectCode(() => tracker.complete('snap_1'), 'SNAPSHOT_EXPIRED');
    expect(events.snapshot()['org_policy_snapshot.abandoned']).toBe(1);

    // start on expired progress reports abandoned rather than silently reopening.
    const restarted = await tracker.start(START);
    expect(restarted.status).toBe('abandoned');
  });
});

describe('org policy snapshot persistence, retries and verification', () => {
  it('retries optimistic conflicts and surfaces an exhausted conflict budget', async () => {
    const base = new InMemoryOrgPolicySnapshotStore();
    let failures = 1;
    const flaky: OrgPolicySnapshotStore = {
      async load(snapshotId) {
        return base.load(snapshotId);
      },
      async save(progress, expectedVersion) {
        if (progress.entries.length === 1 && failures > 0) {
          failures -= 1;
          throw new OrgPolicySnapshotPersistenceError('CONFLICT', 'raced');
        }
        await base.save(progress, expectedVersion);
      },
    };
    const events = createOrgPolicySnapshotEvents(() => undefined);
    const tracker = new OrgPolicySnapshotTracker(flaky, {
      now: () => 1_000_000,
      events,
      resumeWindowSeconds: 60,
      maxConflictRetries: 2,
    });
    await tracker.start(START);
    const recorded = await tracker.recordPolicy('snap_1', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: POLICY_1,
      recordedBy: 'ops_1',
    });
    expect(recorded.checkpoint.version).toBe(2);
    expect(events.snapshot()['org_policy_snapshot.conflict_retried']).toBe(1);

    const alwaysConflict: OrgPolicySnapshotStore = {
      async load(snapshotId) {
        return base.load(snapshotId);
      },
      async save() {
        throw new OrgPolicySnapshotPersistenceError('CONFLICT', 'still racing');
      },
    };
    const exhausted = new OrgPolicySnapshotTracker(alwaysConflict, { maxConflictRetries: 1 });
    await expectCode(() => exhausted.recordPolicy('snap_1', {
      sequence: 2,
      subjectId: 'agent_2',
      policy: POLICY_2,
      recordedBy: 'ops_2',
    }), 'CONFLICT');
    const zero = new OrgPolicySnapshotTracker(alwaysConflict, { maxConflictRetries: 0 });
    await expectCode(() => zero.recordPolicy('snap_1', {
      sequence: 2,
      subjectId: 'agent_2',
      policy: POLICY_2,
      recordedBy: 'ops_2',
    }), 'CONFLICT');

    const brokenStore: OrgPolicySnapshotStore = {
      async load() {
        return null;
      },
      async save() {
        throw new OrgPolicySnapshotPersistenceError('INVALID_SNAPSHOT', 'store corrupt');
      },
    };
    const broken = new OrgPolicySnapshotTracker(brokenStore);
    await expect(broken.start(START)).rejects.toMatchObject({ code: 'INVALID_SNAPSHOT' });
  });

  it('isolates persistence, event-sink and options failures and rejects invalid options', async () => {
    const { tracker, store } = setup();
    await tracker.start(START);
    await tracker.recordPolicy('snap_1', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: POLICY_1,
      recordedBy: 'ops_1',
    });
    const loaded = await store.load('snap_1');
    expect(loaded?.entries).toHaveLength(1);
    // The store returns isolated copies.
    (loaded as OrgPolicySnapshotProgress).entries[0].policy.rules[0].kind = 'mutated';
    expect((await store.load('snap_1'))?.entries[0].policy.rules[0].kind).toBe('max_amount');

    const throwingEvents = {
      emit: () => {
        throw new Error('sink down');
      },
      snapshot: () => ({}),
    };
    const resilient = new OrgPolicySnapshotTracker(new InMemoryOrgPolicySnapshotStore(), {
      events: throwingEvents,
      now: () => 1_000_000,
    });
    await resilient.start(START);
    await resilient.recordPolicy('snap_1', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: POLICY_1,
      recordedBy: 'ops_1',
    });
    await resilient.recordPolicy('snap_1', {
      sequence: 2,
      subjectId: 'agent_2',
      policy: POLICY_2,
      recordedBy: 'ops_2',
    });
    await expect(resilient.complete('snap_1')).resolves.toMatchObject({ alreadyCompleted: false });

    const failingWrite = new OrgPolicySnapshotTracker(new InMemoryOrgPolicySnapshotStore(), {
      events: createOrgPolicySnapshotEvents(() => {
        throw new Error('stdout closed');
      }),
    });
    await expect(failingWrite.start(START)).resolves.toMatchObject({ snapshotId: 'snap_1' });

    expect(() => new OrgPolicySnapshotTracker(new InMemoryOrgPolicySnapshotStore(), { resumeWindowSeconds: 0 })).toThrow(
      OrgPolicySnapshotError,
    );
    expect(() => new OrgPolicySnapshotTracker(new InMemoryOrgPolicySnapshotStore(), { maxConflictRetries: -1 })).toThrow(
      OrgPolicySnapshotError,
    );
  });

  it('detects tampered snapshots and digest mismatches', async () => {
    const { tracker } = setup();
    await tracker.start({ snapshotId: 'snap_t', organizationId: 'org_t', requiredSubjects: ['agent_1'] });
    await tracker.recordPolicy('snap_t', {
      sequence: 1,
      subjectId: 'agent_1',
      policy: POLICY_1,
      recordedBy: 'ops_1',
    });
    const { snapshot } = await tracker.complete('snap_t');
    expect(verifyOrgPolicySnapshot(snapshot).valid).toBe(true);

    expect(verifyOrgPolicySnapshot({ ...snapshot, digest: 'not-a-digest' }).reasons).toContain('digest_format');
    expect(verifyOrgPolicySnapshot({ ...snapshot, schemaVersion: 2 as unknown as 1 }).reasons).toContain('schema_version');
    expect(verifyOrgPolicySnapshot({ ...snapshot, snapshotId: 'bad id' }).reasons).toContain('snapshot_id');
    expect(verifyOrgPolicySnapshot({ ...snapshot, organizationId: '' }).reasons).toContain('organization_id');

    const tamperedEntry = {
      ...snapshot.entries[0],
      policy: { version: 2, rules: [{ id: 'limit', kind: 'max_amount', value: 9999 }] },
    };
    const tampered = verifyOrgPolicySnapshot({
      ...snapshot,
      entries: [tamperedEntry],
    });
    expect(tampered.valid).toBe(false);
    expect(tampered.reasons).toContain('policy_digest:1');
    expect(verifyOrgPolicySnapshot({ ...snapshot, digest: '0'.repeat(64) }).reasons).toContain(
      'snapshot_digest',
    );

    const badSequence = verifyOrgPolicySnapshot({
      ...snapshot,
      entries: [{ ...snapshot.entries[0], sequence: 2 }],
    });
    expect(badSequence.reasons).toContain('sequence:2');
    const swapped = verifyOrgPolicySnapshot({
      ...snapshot,
      entries: [{ ...snapshot.entries[0], policyDigest: '0'.repeat(64) }],
    });
    expect(swapped.reasons).toContain('policy_digest:1');
    expect(verifyOrgPolicySnapshot({ ...snapshot, entries: 'nope' as unknown as [] }).reasons).toEqual([
      'entries_shape',
    ]);
    expect(verifyOrgPolicySnapshot(null as unknown as typeof snapshot).reasons).toEqual(['shape']);
    expect(verifyOrgPolicySnapshot({ ...snapshot, entries: [null as unknown as (typeof snapshot.entries)[number]] }).reasons).toContain(
      'entry_shape:1',
    );
    expect(
      verifyOrgPolicySnapshot({
        ...snapshot,
        entries: [{ ...snapshot.entries[0], subjectId: 'agent_1' }, { ...snapshot.entries[0], sequence: 2 }],
      }).reasons,
    ).toContain('subject_duplicate:agent_1');
  });
});
