import { describe, expect, it } from 'vitest';
import {
  describeEscrowNotification,
  ESCROW_NOTIFICATION_TYPES,
  escrowNotificationKey,
  parseEscrowNotification,
  type EscrowNotification,
} from './index';

const valid: Record<string, Record<string, string>> = {
  'escrow.funded': { escrowId: 'esc-1', amount: '250.5', asset: 'USDC' },
  'milestone.released': { escrowId: 'esc-1', milestoneId: 'm-2', amount: '100', asset: 'USDC' },
  'escrow.disputed': { escrowId: 'esc-1', disputeId: 'd-9' },
  'dispute.resolved': { escrowId: 'esc-1', disputeId: 'd-9', outcome: 'split' },
  'escrow.refunded': { escrowId: 'esc-1', amount: '0.0000001', asset: 'XLM' },
  'escrow.expiring': { escrowId: 'esc-1', expiresAt: '2026-12-20T12:00:00+01:00' },
};

function parsed(type: string): EscrowNotification {
  const result = parseEscrowNotification(type, valid[type]);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.notification;
}

describe('escrow customer notifications (#1788)', () => {
  it('has a valid example and readable copy for every event type', () => {
    for (const type of ESCROW_NOTIFICATION_TYPES) {
      const content = describeEscrowNotification(parsed(type));
      expect(content.title.length).toBeGreaterThan(0);
      expect(content.body).toContain('esc-1');
      expect(Object.values(content.data)).toContain('esc-1');
    }
  });

  it('raises priority for disputes and expiry', () => {
    const priority = Object.fromEntries(
      ESCROW_NOTIFICATION_TYPES.map((t) => [t, describeEscrowNotification(parsed(t)).priority]),
    );
    expect(priority).toEqual({
      'escrow.funded': 'normal',
      'milestone.released': 'normal',
      'escrow.disputed': 'high',
      'dispute.resolved': 'high',
      'escrow.refunded': 'normal',
      'escrow.expiring': 'urgent',
    });
  });

  it('states the dispute outcome', () => {
    expect(describeEscrowNotification(parsed('dispute.resolved')).body).toContain('split between you and the provider');
  });

  it('normalises the expiry time and keys on it', () => {
    const n = parsed('escrow.expiring');
    expect(n.payload).toEqual({ escrowId: 'esc-1', expiresAt: '2026-12-20T11:00:00.000Z' });
    const sameInstant = parseEscrowNotification('escrow.expiring', { escrowId: 'esc-1', expiresAt: '2026-12-20T11:00:00Z' });
    expect(sameInstant.ok && escrowNotificationKey(sameInstant.notification)).toBe(escrowNotificationKey(n));
  });

  it('keys each milestone and dispute separately', () => {
    const m2 = parsed('milestone.released');
    const m3 = parseEscrowNotification('milestone.released', { ...valid['milestone.released'], milestoneId: 'm-3' });
    expect(m3.ok && escrowNotificationKey(m3.notification)).not.toBe(escrowNotificationKey(m2));
    expect(escrowNotificationKey(parsed('escrow.funded'))).toBe('escrow.funded:esc-1');
  });

  it('rejects unknown types, non-objects, missing, malformed and extra fields', () => {
    expect(parseEscrowNotification('escrow.exploded', {})).toEqual({
      ok: false,
      issues: [{ field: 'type', message: 'is not a known escrow notification type' }],
    });
    expect(parseEscrowNotification('escrow.funded', [])).toMatchObject({ ok: false, issues: [{ field: 'payload' }] });

    const result = parseEscrowNotification('escrow.funded', {
      escrowId: 'esc 1',
      amount: '1.12345678',
      memo: 'hi',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((i) => i.field)).toEqual(['escrowId', 'amount', 'asset', 'memo']);
    }
  });

  it('rejects zero, negative and padded amounts and lower-case assets', () => {
    for (const amount of ['0', '0.0', '-1', '01', '1.', '1e3', '']) {
      expect(parseEscrowNotification('escrow.funded', { ...valid['escrow.funded'], amount }).ok).toBe(false);
    }
    expect(parseEscrowNotification('escrow.funded', { ...valid['escrow.funded'], asset: 'usdc' }).ok).toBe(false);
  });
});
