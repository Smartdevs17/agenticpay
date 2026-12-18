import { describe, expect, it } from 'vitest';
import { AUDIT_GENESIS_HASH, MandateAuditLog, hashAuditEntry, verifyAuditChain } from '../audit_log.js';
import { AbuseReportIntake } from '../abuse_reports.js';
import { MandateError, MandateRegistry } from '../mandates.js';
import { signDirectDebitPayload, verifyDirectDebitSignature, parseWebhookSecrets } from '../signature.js';

const T = 1_800_000_000_000;
const SECRET = 'test-webhook-secret-'.padEnd(40, 'x');
const FINGERPRINT_SECRET = 'fp_'.padEnd(40, 'y');

function activeMandate(registry = new MandateRegistry(), id = 'md_1', reference = 'REF-1') {
  registry.create({ id, reference, merchantId: 'm_1', currency: 'GBP', maxAmountMinor: 5000n }, T);
  registry.transition(id, 'activate', 'provider', T + 1);
  return registry;
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as MandateError).code;
  }
  return undefined;
}

describe('direct debit webhook signature', () => {
  const body = '{"id":"evt_1"}';
  const now = T / 1000;

  it('accepts a fresh signature from any configured secret', () => {
    const header = signDirectDebitPayload(SECRET, body, now);
    expect(verifyDirectDebitSignature(header, body, [SECRET], now)).toEqual({ ok: true, timestamp: now });
    const rotating = ['new_'.padEnd(40, 'z'), SECRET];
    expect(verifyDirectDebitSignature(header, body, rotating, now + 10)).toMatchObject({ ok: true });
  });

  it('accepts any of several v1 values while the provider rotates', () => {
    const other = signDirectDebitPayload('other_'.padEnd(40, 'q'), body, now).split(',')[1];
    const header = `${signDirectDebitPayload(SECRET, body, now)},${other}`;
    expect(verifyDirectDebitSignature(header, body, [SECRET], now)).toMatchObject({ ok: true });
  });

  it('refuses stale, tampered, malformed and unconfigured deliveries', () => {
    const header = signDirectDebitPayload(SECRET, body, now);
    expect(verifyDirectDebitSignature(header, body, [SECRET], now + 301)).toEqual({ ok: false, reason: 'stale' });
    expect(verifyDirectDebitSignature(header, '{"id":"evt_2"}', [SECRET], now)).toEqual({ ok: false, reason: 'mismatch' });
    expect(verifyDirectDebitSignature('v1=abc', body, [SECRET], now)).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyDirectDebitSignature(undefined, body, [SECRET], now)).toEqual({ ok: false, reason: 'missing' });
    expect(verifyDirectDebitSignature(header, body, [], now)).toEqual({ ok: false, reason: 'unconfigured' });
  });

  it('ignores secrets too short to be safe', () => {
    expect(parseWebhookSecrets(` ${SECRET} , short ,`)).toEqual([SECRET]);
    expect(parseWebhookSecrets(undefined)).toEqual([]);
  });
});

describe('mandate audit log', () => {
  it('chains entries from genesis and detects edits, drops and reordering', () => {
    const log = new MandateAuditLog();
    log.append({ at: T, mandateId: 'md_1', action: 'mandate.created', actor: 'provider', detail: { b: 1, a: 'x' } });
    log.append({ at: T + 1, mandateId: 'md_1', action: 'mandate.activated', actor: 'provider', detail: {} });
    log.append({ at: T + 2, mandateId: 'md_1', action: 'debit.accepted', actor: 'provider', detail: { amountMinor: '100' } });
    const entries = log.since();

    expect(entries[0].prevHash).toBe(AUDIT_GENESIS_HASH);
    expect(verifyAuditChain(entries)).toEqual({ ok: true, head: log.head });
    expect(verifyAuditChain(entries.slice(1), { seq: 0, hash: entries[0].hash })).toEqual({ ok: true, head: log.head });
    expect(verifyAuditChain([entries[0], { ...entries[1], actor: 'operator' }, entries[2]])).toMatchObject({ ok: false, brokenAt: 1, reason: 'hash mismatch' });
    expect(verifyAuditChain([entries[0], entries[2]])).toMatchObject({ ok: false, brokenAt: 1, reason: 'sequence gap' });
    expect(Object.isFrozen(entries[0])).toBe(true);
  });

  it('hashes detail independent of key order', () => {
    const base = { seq: 0, at: T, mandateId: 'md', action: 'mandate.created' as const, actor: 'provider' as const, prevHash: AUDIT_GENESIS_HASH };
    expect(hashAuditEntry({ ...base, detail: { a: 1, b: 2 } })).toBe(hashAuditEntry({ ...base, detail: { b: 2, a: 1 } }));
    expect(hashAuditEntry({ ...base, detail: { a: 1 } })).not.toBe(hashAuditEntry({ ...base, detail: { a: 2 } }));
  });
});

describe('mandate state machine', () => {
  it('follows the documented lifecycle and audits each step', () => {
    const registry = activeMandate();
    registry.transition('md_1', 'suspend', 'provider', T + 2, { reason: 'provider_dispute' });
    registry.transition('md_1', 'reinstate', 'operator', T + 3);
    registry.transition('md_1', 'cancel', 'provider', T + 4);

    expect(registry.get('md_1')?.status).toBe('cancelled');
    expect(registry.audit.forMandate('md_1').map((entry) => entry.action)).toEqual([
      'mandate.created',
      'mandate.activated',
      'mandate.suspended',
      'mandate.reinstated',
      'mandate.cancelled',
    ]);
    expect(verifyAuditChain(registry.audit.since())).toMatchObject({ ok: true });
  });

  it('refuses illegal transitions and transitions by the wrong actor, and audits the attempt', () => {
    const registry = activeMandate();
    expect(codeOf(() => registry.transition('md_1', 'activate', 'provider', T + 2))).toBe('ILLEGAL_TRANSITION');
    // Only an operator may lift a suspension.
    registry.transition('md_1', 'suspend', 'system', T + 3);
    expect(codeOf(() => registry.transition('md_1', 'reinstate', 'provider', T + 4))).toBe('ILLEGAL_TRANSITION');
    registry.transition('md_1', 'cancel', 'operator', T + 5);
    expect(codeOf(() => registry.transition('md_1', 'reinstate', 'operator', T + 6))).toBe('ILLEGAL_TRANSITION');

    expect(registry.metrics.transitionsRejected).toBe(3);
    expect(registry.audit.forMandate('md_1').filter((entry) => entry.action === 'mandate.transition_rejected').map((entry) => entry.detail)).toEqual([
      { transition: 'activate', from: 'active' },
      { transition: 'reinstate', from: 'suspended' },
      { transition: 'reinstate', from: 'cancelled' },
    ]);
  });

  it('validates new mandates and refuses duplicates', () => {
    const registry = activeMandate();
    expect(codeOf(() => registry.create({ id: 'md_1', reference: 'REF-9', merchantId: 'm', currency: 'GBP', maxAmountMinor: 1n }, T))).toBe('MANDATE_EXISTS');
    expect(codeOf(() => registry.create({ id: 'md_2', reference: 'REF-1', merchantId: 'm', currency: 'GBP', maxAmountMinor: 1n }, T))).toBe('MANDATE_EXISTS');
    expect(codeOf(() => registry.create({ id: 'md_3', reference: 'REF-3', merchantId: 'm', currency: 'gbp', maxAmountMinor: 1n }, T))).toBe('INVALID_MANDATE');
    expect(codeOf(() => registry.create({ id: 'md_4', reference: 'REF-4', merchantId: 'm', currency: 'GBP', maxAmountMinor: 0n }, T))).toBe('INVALID_MANDATE');
    expect(codeOf(() => registry.transition('nope', 'cancel', 'provider', T))).toBe('MANDATE_NOT_FOUND');
  });
});

describe('debits against mandates', () => {
  it('accepts debits on an active mandate within its cap, once per debit id', () => {
    const registry = activeMandate();
    const debit = { debitId: 'db_1', mandateId: 'md_1', amountMinor: 5000n, currency: 'GBP' };
    expect(registry.recordDebit(debit, T + 2).status).toBe('accepted');
    expect(registry.recordDebit(debit, T + 3).status).toBe('duplicate');
    expect(codeOf(() => registry.recordDebit({ ...debit, amountMinor: 10n }, T + 4))).toBe('INVALID_DEBIT');
    expect(registry.get('md_1')?.debitCount).toBe(1);
    expect(registry.metrics.debitsAccepted).toBe(1);
  });

  it('refuses debits that are over the cap, in another currency or on a non-active mandate', () => {
    const registry = activeMandate();
    const debit = { debitId: 'db_1', mandateId: 'md_1', amountMinor: 100n, currency: 'GBP' };
    expect(codeOf(() => registry.recordDebit({ ...debit, amountMinor: 5001n }, T))).toBe('AMOUNT_EXCEEDS_MANDATE');
    expect(codeOf(() => registry.recordDebit({ ...debit, currency: 'EUR' }, T))).toBe('CURRENCY_MISMATCH');
    registry.transition('md_1', 'suspend', 'provider', T + 2);
    expect(codeOf(() => registry.recordDebit(debit, T + 3))).toBe('MANDATE_NOT_ACTIVE');
    expect(registry.metrics.debitsRejected).toEqual({ AMOUNT_EXCEEDS_MANDATE: 1, CURRENCY_MISMATCH: 1, MANDATE_NOT_ACTIVE: 1 });
    expect(registry.audit.forMandate('md_1').filter((entry) => entry.action === 'debit.rejected').map((entry) => entry.detail.code)).toEqual([
      'AMOUNT_EXCEEDS_MANDATE',
      'CURRENCY_MISMATCH',
      'MANDATE_NOT_ACTIVE',
    ]);
    // A rejected debit id may be resubmitted once the problem is fixed.
    registry.transition('md_1', 'reinstate', 'operator', T + 4);
    expect(registry.recordDebit(debit, T + 5).status).toBe('accepted');
  });
});

describe('abuse report intake', () => {
  const report = { mandateReference: 'REF-1', category: 'unauthorized_debit', description: 'I never signed this' };

  it('moves a mandate to review once enough distinct reporters report it, blocking debits', () => {
    const registry = activeMandate();
    const intake = new AbuseReportIntake(registry, { fingerprintSecret: FINGERPRINT_SECRET, reviewThreshold: 3 });

    expect(intake.submit(report, '203.0.113.1', T)).toMatchObject({ status: 'accepted', escalated: false });
    expect(intake.submit(report, '203.0.113.2', T)).toMatchObject({ status: 'accepted', escalated: false });
    expect(intake.submit(report, '203.0.113.3', T)).toMatchObject({ status: 'accepted', escalated: true });

    expect(registry.get('md_1')?.status).toBe('under_review');
    expect(codeOf(() => registry.recordDebit({ debitId: 'db_9', mandateId: 'md_1', amountMinor: 1n, currency: 'GBP' }, T))).toBe('MANDATE_NOT_ACTIVE');
    expect(intake.metrics).toMatchObject({ accepted: 3, escalations: 1 });
    const audited = registry.audit.forMandate('md_1');
    expect(audited.filter((entry) => entry.action === 'abuse_report.received')).toHaveLength(3);
    expect(audited.at(-2)).toMatchObject({ action: 'mandate.under_review', actor: 'system', detail: { reason: 'abuse_reports', distinctReporters: 3, from: 'active' } });
  });

  it('counts one reporter once per mandate, and never stores or audits raw addresses or text', () => {
    const registry = activeMandate();
    const intake = new AbuseReportIntake(registry, { fingerprintSecret: FINGERPRINT_SECRET, reviewThreshold: 2 });
    const first = intake.submit(report, '203.0.113.1', T);
    const again = intake.submit({ ...report, category: 'other' }, '203.0.113.1', T + 1);

    expect(again).toEqual({ status: 'duplicate', reportId: (first as { reportId: string }).reportId });
    expect(registry.get('md_1')?.status).toBe('active');
    const stored = JSON.stringify(intake.reportsFor('md_1'));
    expect(stored).not.toContain('203.0.113.1');
    const audit = JSON.stringify(registry.audit.since());
    expect(audit).not.toContain('203.0.113.1');
    expect(audit).not.toContain('I never signed this');
  });

  it('rate-limits each reporter and answers unknown references like known ones', () => {
    const registry = activeMandate();
    const intake = new AbuseReportIntake(registry, { fingerprintSecret: FINGERPRINT_SECRET, maxReportsPerWindow: 2, windowMs: 60_000 });

    expect(intake.submit({ ...report, mandateReference: 'UNKNOWN-1' }, '198.51.100.7', T)).toMatchObject({ status: 'accepted', escalated: false });
    expect(intake.submit({ ...report, mandateReference: 'UNKNOWN-2' }, '198.51.100.7', T + 1)).toMatchObject({ status: 'accepted' });
    expect(intake.submit(report, '198.51.100.7', T + 2)).toEqual({ status: 'rate_limited', retryAfterSeconds: 60 });
    expect(intake.submit(report, '198.51.100.7', T + 60_001)).toMatchObject({ status: 'accepted' });
    expect(intake.metrics).toMatchObject({ unknownReference: 2, rateLimited: 1 });
  });

  it('validates input', () => {
    const intake = new AbuseReportIntake(activeMandate(), { fingerprintSecret: FINGERPRINT_SECRET });
    for (const bad of [null, [], { ...report, category: 'spam' }, { ...report, mandateReference: '' }, { ...report, description: 'x'.repeat(2001) }, { ...report, email: 'a@b.c' }]) {
      expect(intake.submit(bad, '203.0.113.9', T)).toMatchObject({ status: 'invalid' });
    }
    expect(() => new AbuseReportIntake(new MandateRegistry(), { fingerprintSecret: 'short' })).toThrow();
  });
});
