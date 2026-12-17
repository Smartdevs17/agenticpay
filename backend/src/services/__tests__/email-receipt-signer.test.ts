import { describe, it, expect } from 'vitest';
import { EmailReceiptSigner, EmailReceiptData } from '../email-receipt-signer';

describe('Email Receipt Signer', () => {
  const secret = 'test-secret-min-32-characters-long!!!';
  const signer = new EmailReceiptSigner(secret);

  const validReceipt: EmailReceiptData = {
    paymentId: 'pay-123',
    amount: 1000.5,
    currency: 'USD',
    recipientEmail: 'user@example.com',
    recipientAddress: '0x' + '1'.repeat(40),
    senderAddress: '0x' + '2'.repeat(40),
    timestamp: new Date().toISOString(),
    transactionHash: '0x' + 'a'.repeat(64),
  };

  describe('sign', () => {
    it('signs valid receipt data', () => {
      const signed = signer.sign(validReceipt);
      expect(signed).toHaveProperty('signature');
      expect(signed).toHaveProperty('signedAt');
      expect(signed.signature).toMatch(/^[a-f0-9]{64}$/);
    });

    it('rejects invalid payment ID', () => {
      const invalid = { ...validReceipt, paymentId: '' };
      expect(() => signer.sign(invalid)).toThrow();
    });

    it('rejects invalid amount', () => {
      const invalid = { ...validReceipt, amount: -100 };
      expect(() => signer.sign(invalid)).toThrow();
    });

    it('rejects invalid email', () => {
      const invalid = { ...validReceipt, recipientEmail: 'invalid' };
      expect(() => signer.sign(invalid)).toThrow();
    });

    it('rejects invalid Ethereum address', () => {
      const invalid = { ...validReceipt, recipientAddress: '0xinvalid' };
      expect(() => signer.sign(invalid)).toThrow();
    });

    it('rejects invalid transaction hash', () => {
      const invalid = { ...validReceipt, transactionHash: 'invalid' };
      expect(() => signer.sign(invalid)).toThrow();
    });

    it('rejects invalid currency', () => {
      const invalid = { ...validReceipt, currency: 'invalid-currency' };
      expect(() => signer.sign(invalid)).toThrow();
    });
  });

  describe('verify', () => {
    it('verifies a correctly signed receipt', () => {
      const signed = signer.sign(validReceipt);
      const verified = signer.verify(signed);
      expect(verified).toEqual(validReceipt);
    });

    it('rejects tampered receipt data', () => {
      const signed = signer.sign(validReceipt);
      const tampered = { ...signed, amount: 2000 };
      expect(() => signer.verify(tampered)).toThrow('Email receipt signature is invalid');
    });

    it('rejects invalid signature format', () => {
      const signed = signer.sign(validReceipt);
      const invalid = { ...signed, signature: 'invalid' };
      expect(() => signer.verify(invalid)).toThrow('Email receipt signature has invalid format');
    });

    it('rejects signature from future', () => {
      const signed = signer.sign(validReceipt);
      const futureTime = new Date(Date.now() + 10000).toISOString();
      expect(() => signer.verify(signed, futureTime)).toThrow('Email receipt signature is from the future');
    });

    it('rejects very old signatures', () => {
      const signed = signer.sign(validReceipt);
      const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      expect(() => signer.verify(signed, oldTime)).toThrow('Email receipt signature is too old to verify');
    });
  });

  describe('signature consistency', () => {
    it('produces the same signature for same input', () => {
      const signed1 = signer.sign(validReceipt);
      const signed2 = signer.sign(validReceipt);
      expect(signed1.signature).toBe(signed2.signature);
    });

    it('produces different signatures with different secret', () => {
      const signer2 = new EmailReceiptSigner('different-secret-min-32-characters-long!!!');
      const signed1 = signer.sign(validReceipt);
      const signed2 = signer2.sign(validReceipt);
      expect(signed1.signature).not.toBe(signed2.signature);
    });
  });

  describe('input validation edge cases', () => {
    it('rejects very long email', () => {
      const invalid = { ...validReceipt, recipientEmail: 'a'.repeat(321) + '@example.com' };
      expect(() => signer.sign(invalid)).toThrow();
    });

    it('rejects very long currency', () => {
      const invalid = { ...validReceipt, currency: 'A'.repeat(11) };
      expect(() => signer.sign(invalid)).toThrow();
    });

    it('rejects very long transaction hash', () => {
      const invalid = { ...validReceipt, transactionHash: '0x' + 'a'.repeat(257) };
      expect(() => signer.sign(invalid)).toThrow();
    });

    it('accepts boundary values', () => {
      const valid = {
        ...validReceipt,
        amount: 0.01,
        recipientEmail: 'user@example.co',
        currency: 'BTC',
      };
      const signed = signer.sign(valid);
      expect(signed.signature).toMatch(/^[a-f0-9]{64}$/);
    });
  });
});
