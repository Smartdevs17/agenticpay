import { describe, it, expect } from 'vitest';
import {
  validateAgentId,
  validateUserId,
  validateTokenId,
  validatePaymentId,
  validateTxHash,
  validateEthereumAddress,
  validateAmount,
  validateTimestamp,
  validateContentLength,
  validateTtl,
} from '../inputValidators';

describe('Input Validators', () => {
  describe('validateAgentId', () => {
    it('accepts valid agent IDs', () => {
      expect(validateAgentId('agent-123')).toEqual({ valid: true });
      expect(validateAgentId('Agent_456')).toEqual({ valid: true });
      expect(validateAgentId('a')).toEqual({ valid: true });
    });

    it('rejects non-string inputs', () => {
      expect(validateAgentId(123)).toEqual({ valid: false, error: 'Agent ID must be a string' });
      expect(validateAgentId(null)).toEqual({ valid: false, error: 'Agent ID must be a string' });
      expect(validateAgentId(undefined)).toEqual({ valid: false, error: 'Agent ID must be a string' });
    });

    it('rejects empty strings', () => {
      expect(validateAgentId('')).toEqual({ valid: false, error: 'Agent ID cannot be empty' });
      expect(validateAgentId('   ')).toEqual({ valid: false, error: 'Agent ID cannot be empty' });
    });

    it('rejects IDs exceeding length limit', () => {
      const longId = 'a'.repeat(257);
      expect(validateAgentId(longId)).toEqual({ valid: false, error: 'Agent ID exceeds maximum length of 256 characters' });
    });

    it('rejects IDs with invalid characters', () => {
      expect(validateAgentId('agent@123')).toEqual({ valid: false, error: 'Agent ID contains invalid characters' });
      expect(validateAgentId('agent.123')).toEqual({ valid: false, error: 'Agent ID contains invalid characters' });
      expect(validateAgentId('agent 123')).toEqual({ valid: false, error: 'Agent ID contains invalid characters' });
    });
  });

  describe('validatePaymentId', () => {
    it('accepts valid payment IDs', () => {
      expect(validatePaymentId('pay-abc123')).toEqual({ valid: true });
      expect(validatePaymentId('payment_456')).toEqual({ valid: true });
    });

    it('rejects empty or invalid formats', () => {
      expect(validatePaymentId('')).toEqual({ valid: false, error: 'Payment ID cannot be empty' });
      expect(validatePaymentId('pay@123')).toEqual({ valid: false, error: 'Payment ID contains invalid characters' });
    });
  });

  describe('validateTxHash', () => {
    it('accepts valid transaction hashes', () => {
      expect(validateTxHash('0x' + 'a'.repeat(64))).toEqual({ valid: true });
      expect(validateTxHash('a'.repeat(64))).toEqual({ valid: true });
    });

    it('rejects invalid hash formats', () => {
      expect(validateTxHash('invalid')).toEqual({ valid: false, error: 'Transaction hash must be a valid hex string' });
      expect(validateTxHash('0xGGGG')).toEqual({ valid: false, error: 'Transaction hash must be a valid hex string' });
    });
  });

  describe('validateEthereumAddress', () => {
    it('accepts valid Ethereum addresses', () => {
      expect(validateEthereumAddress('0x' + '1'.repeat(40))).toEqual({ valid: true });
      expect(validateEthereumAddress('0x' + 'a'.repeat(40))).toEqual({ valid: true });
    });

    it('rejects invalid addresses', () => {
      expect(validateEthereumAddress('0x' + 'a'.repeat(39))).toEqual({ valid: false, error: 'Invalid Ethereum address format' });
      expect(validateEthereumAddress('invalid')).toEqual({ valid: false, error: 'Invalid Ethereum address format' });
    });
  });

  describe('validateAmount', () => {
    it('accepts valid amounts', () => {
      expect(validateAmount(100)).toEqual({ valid: true });
      expect(validateAmount(0.5)).toEqual({ valid: true });
      expect(validateAmount('1000')).toEqual({ valid: true });
    });

    it('rejects invalid amounts', () => {
      expect(validateAmount(0)).toEqual({ valid: false, error: 'Amount must be positive' });
      expect(validateAmount(-100)).toEqual({ valid: false, error: 'Amount must be positive' });
      expect(validateAmount(Infinity)).toEqual({ valid: false, error: 'Amount must be a finite number' });
      expect(validateAmount(NaN)).toEqual({ valid: false, error: 'Amount must be a finite number' });
    });

    it('respects maximum amount', () => {
      expect(validateAmount(1_000_001)).toEqual({ valid: false, error: 'Amount exceeds maximum of 1000000' });
    });
  });

  describe('validateTimestamp', () => {
    it('accepts valid ISO timestamps', () => {
      expect(validateTimestamp(new Date().toISOString())).toEqual({ valid: true });
    });

    it('rejects invalid timestamps', () => {
      expect(validateTimestamp('invalid')).toEqual({ valid: false, error: 'Invalid timestamp format' });
      expect(validateTimestamp('')).toEqual({ valid: false, error: 'Timestamp cannot be empty' });
    });

    it('rejects future timestamps beyond tolerance', () => {
      const futureDate = new Date(Date.now() + 120000).toISOString();
      expect(validateTimestamp(futureDate)).toEqual({ valid: false, error: 'Timestamp cannot be more than 1 minute in the future' });
    });
  });

  describe('validateContentLength', () => {
    it('accepts valid content lengths', () => {
      expect(validateContentLength(1000)).toEqual({ valid: true });
      expect(validateContentLength('5000')).toEqual({ valid: true });
    });

    it('rejects invalid content lengths', () => {
      expect(validateContentLength(-100)).toEqual({ valid: false, error: 'Content length cannot be negative' });
      expect(validateContentLength(0)).toEqual({ valid: false, error: 'Content length cannot be negative' });
      expect(validateContentLength(undefined)).toEqual({ valid: false, error: 'Content length must be a number' });
    });

    it('rejects content lengths exceeding limit', () => {
      expect(validateContentLength(1024 * 1024 + 1, 1024 * 1024)).toEqual({
        valid: false,
        error: 'Content length exceeds maximum of 1048576 bytes',
      });
    });
  });

  describe('validateTtl', () => {
    it('accepts valid TTL values', () => {
      expect(validateTtl(300, 1, 3600)).toEqual({ valid: true });
      expect(validateTtl(1, 1, 3600)).toEqual({ valid: true });
      expect(validateTtl(3600, 1, 3600)).toEqual({ valid: true });
    });

    it('rejects invalid TTL values', () => {
      expect(validateTtl(0, 1, 3600)).toEqual({ valid: false, error: 'TTL must be at least 1 seconds' });
      expect(validateTtl(3601, 1, 3600)).toEqual({ valid: false, error: 'TTL cannot exceed 3600 seconds' });
      expect(validateTtl(1.5, 1, 3600)).toEqual({ valid: false, error: 'TTL must be an integer' });
    });
  });
});
