import { describe, expect, it } from 'vitest';
import {
  SessionRefreshReceiptLedger,
  type SessionRefreshTelemetryEvent,
} from './index';

describe('SessionRefreshReceiptLedger', () => {
  it('rotates handles along a verifiable receipt chain and deduplicates idempotent retries', () => {
    let clock = 1_700_000_000_000;
    const events: SessionRefreshTelemetryEvent[] = [];
    const ledger = new SessionRefreshReceiptLedger({
      now: () => clock,
      graceWindowMs: 2_000,
      observability: { onEvent: (ev) => events.push(ev) },
    });

    ledger.registerFamily({
      sessionFamilyId: 'fam-alpha',
      subjectId: 'user-101',
      initialHandle: 'handle-init-1',
    });

    const first = ledger.refresh({
      sessionFamilyId: 'fam-alpha',
      subjectId: 'user-101',
      currentHandle: 'handle-init-1',
      idempotencyKey: 'idem-rot-1',
      correlationId: 'corr-1',
    });
    expect(first.ok).toBe(true);
    expect(first.replayed).toBe(false);
    expect(first.receipt?.sequence).toBe(1);

    clock += 10_000;
    const replay = ledger.refresh({
      sessionFamilyId: 'fam-alpha',
      subjectId: 'user-101',
      currentHandle: 'handle-init-1',
      idempotencyKey: 'idem-rot-1',
    });
    expect(replay.ok).toBe(true);
    expect(replay.replayed).toBe(true);
    expect(replay.receipt?.receiptId).toBe(first.receipt?.receiptId);
    expect(replay.receipt?.nextHandle).toBe(first.receipt?.nextHandle);

    const conflict = ledger.refresh({
      sessionFamilyId: 'fam-alpha',
      subjectId: 'user-101',
      currentHandle: 'different-handle',
      idempotencyKey: 'idem-rot-1',
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.status).toBe(409);
    expect(conflict.code).toBe('IDEMPOTENCY_CONFLICT');

    const second = ledger.refresh({
      sessionFamilyId: 'fam-alpha',
      subjectId: 'user-101',
      currentHandle: first.receipt!.nextHandle,
      idempotencyKey: 'idem-rot-2',
    });
    expect(second.ok).toBe(true);
    expect(second.receipt?.sequence).toBe(2);
    expect(second.receipt?.previousReceiptHash).toBe(first.receipt?.receiptHash);

    const verification = ledger.verifyReceiptChain('fam-alpha');
    expect(verification).toEqual({ valid: true, count: 2 });

    const metrics = ledger.getMetrics();
    expect(metrics.rotations).toBe(2);
    expect(metrics.idempotentReplays).toBe(1);
    expect(metrics.idempotencyConflicts).toBe(1);
    expect(events.map((e) => e.event)).toEqual([
      'session_refresh.registered',
      'session_refresh.rotated',
      'session_refresh.replayed',
      'session_refresh.conflict',
      'session_refresh.rotated',
    ]);
  });

  it('revokes the entire session family when a retired handle is reused outside grace window', () => {
    let clock = 1_700_000_000_000;
    const ledger = new SessionRefreshReceiptLedger({
      now: () => clock,
      graceWindowMs: 1_000,
    });

    ledger.registerFamily({
      sessionFamilyId: 'fam-beta',
      subjectId: 'user-202',
      initialHandle: 'handle-beta-0',
    });

    const rot1 = ledger.refresh({
      sessionFamilyId: 'fam-beta',
      subjectId: 'user-202',
      currentHandle: 'handle-beta-0',
      idempotencyKey: 'idem-b1',
    });
    expect(rot1.ok).toBe(true);

    clock += 5_000;
    const reuse = ledger.refresh({
      sessionFamilyId: 'fam-beta',
      subjectId: 'user-202',
      currentHandle: 'handle-beta-0',
      idempotencyKey: 'idem-b-attacker',
    });
    expect(reuse.ok).toBe(false);
    expect(reuse.status).toBe(401);
    expect(reuse.code).toBe('HANDLE_REUSE_DETECTED');
    expect(ledger.isFamilyRevoked('fam-beta')).toBe(true);

    const legitimateAfterRevoke = ledger.refresh({
      sessionFamilyId: 'fam-beta',
      subjectId: 'user-202',
      currentHandle: rot1.receipt!.nextHandle,
      idempotencyKey: 'idem-b2',
    });
    expect(legitimateAfterRevoke.ok).toBe(false);
    expect(legitimateAfterRevoke.status).toBe(401);
    expect(legitimateAfterRevoke.code).toBe('SESSION_REVOKED');
  });
});
