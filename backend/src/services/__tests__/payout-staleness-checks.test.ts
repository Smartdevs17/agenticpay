import { describe, it, expect } from 'vitest';
import { PayoutStalnessChecker, PayoutItem } from '../payout-staleness-checks';

describe('Payout Staleness Checker', () => {
  const checker = new PayoutStalnessChecker();
  const now = Math.floor(Date.now() / 1000);

  const validPayout: PayoutItem = {
    id: 'payout-123',
    batchId: 'batch-456',
    createdAt: now - 3600,
    scheduledFor: now + 3600,
    status: 'pending',
    amount: 1000,
    recipientId: '0x' + 'a'.repeat(40),
  };

  describe('isStaleByAge', () => {
    it('returns false for recent payouts', () => {
      expect(checker.isStaleByAge(validPayout, now)).toBe(false);
    });

    it('returns true for payouts older than max age', () => {
      const stale = { ...validPayout, createdAt: now - 25 * 24 * 60 * 60 };
      expect(checker.isStaleByAge(stale, now)).toBe(true);
    });
  });

  describe('hasInvalidSchedule', () => {
    it('returns false for valid future schedule', () => {
      expect(checker.hasInvalidSchedule(validPayout, now)).toBe(false);
    });

    it('returns true for schedule too far in the past', () => {
      const invalid = { ...validPayout, scheduledFor: now - 600 };
      expect(checker.hasInvalidSchedule(invalid, now)).toBe(true);
    });

    it('returns true for schedule too far in the future', () => {
      const invalid = { ...validPayout, scheduledFor: now + 8 * 24 * 60 * 60 };
      expect(checker.hasInvalidSchedule(invalid, now)).toBe(true);
    });
  });

  describe('isReadyForExecution', () => {
    it('returns true when schedule time has passed', () => {
      const ready = { ...validPayout, scheduledFor: now - 100 };
      expect(checker.isReadyForExecution(ready, now)).toBe(true);
    });

    it('returns false when schedule time is in future', () => {
      expect(checker.isReadyForExecution(validPayout, now)).toBe(false);
    });
  });

  describe('validatePayout', () => {
    it('validates correct payout data', () => {
      expect(checker.validatePayout(validPayout, now)).toEqual({ valid: true });
    });

    it('rejects invalid payout ID', () => {
      const invalid = { ...validPayout, id: '' };
      expect(checker.validatePayout(invalid, now)).toEqual({ valid: false, error: 'Invalid payout ID' });
    });

    it('rejects invalid batch ID', () => {
      const invalid = { ...validPayout, batchId: '' };
      expect(checker.validatePayout(invalid, now)).toEqual({ valid: false, error: 'Invalid batch ID' });
    });

    it('rejects invalid amount', () => {
      const invalid = { ...validPayout, amount: -100 };
      expect(checker.validatePayout(invalid, now)).toEqual({ valid: false, error: 'Invalid payout amount' });
    });

    it('rejects stale payouts', () => {
      const stale = { ...validPayout, createdAt: now - 25 * 24 * 60 * 60 };
      expect(checker.validatePayout(stale, now)).toEqual({ valid: false, error: 'Payout is too old to process' });
    });

    it('rejects invalid schedules', () => {
      const invalid = { ...validPayout, scheduledFor: now + 8 * 24 * 60 * 60 };
      expect(checker.validatePayout(invalid, now)).toEqual({ valid: false, error: 'Payout has an invalid schedule time' });
    });
  });

  describe('filterStalePayouts', () => {
    it('separates valid and stale payouts', () => {
      const payouts = [
        validPayout,
        { ...validPayout, id: 'payout-stale', createdAt: now - 25 * 24 * 60 * 60 },
        { ...validPayout, id: 'payout-invalid-amount', amount: -100 },
      ];

      const result = checker.filterStalePayouts(payouts, now);
      expect(result.valid).toHaveLength(1);
      expect(result.rejected).toHaveLength(2);
    });
  });

  describe('getConfig', () => {
    it('returns configuration details', () => {
      const config = checker.getConfig();
      expect(config).toHaveProperty('maxPayoutAgeSeconds');
      expect(config).toHaveProperty('maxFutureScheduleSeconds');
      expect(config).toHaveProperty('clockSkewToleranceSeconds');
    });
  });
});
