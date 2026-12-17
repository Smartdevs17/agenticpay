/**
 * Email receipt signing with fuzz-tested inputs — Issue #1841
 * Signs email receipts using HMAC-SHA256 to ensure integrity and authenticity.
 * Validates all inputs against fuzz-tested constraints before processing.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { logger } from '../utils/logger.js';
import {
  validatePaymentId,
  validateAmount,
  validateTimestamp,
  validateEthereumAddress,
} from '../lib/inputValidators.js';

export interface EmailReceiptData {
  paymentId: string;
  amount: number;
  currency: string;
  recipientEmail: string;
  recipientAddress: string;
  senderAddress: string;
  timestamp: string;
  transactionHash: string;
}

export interface SignedEmailReceipt extends EmailReceiptData {
  signature: string;
  signedAt: string;
}

/** Minimum length for email receipt signing secret. */
const MIN_SECRET_LENGTH = 32;

/** Maximum email length. */
const MAX_EMAIL_LENGTH = 320;

/** Maximum currency code length. */
const MAX_CURRENCY_LENGTH = 10;

/** Maximum transaction hash length. */
const MAX_TX_HASH_LENGTH = 256;

export class EmailReceiptSigner {
  private secret: string;

  constructor(secret?: string) {
    if (secret) {
      if (secret.length < MIN_SECRET_LENGTH) {
        throw new Error(`Email receipt signing secret must be at least ${MIN_SECRET_LENGTH} characters`);
      }
      this.secret = secret;
    } else {
      this.secret = process.env.EMAIL_RECEIPT_SIGNING_SECRET || '';
      if (!this.secret && process.env.NODE_ENV === 'production') {
        throw new Error('EMAIL_RECEIPT_SIGNING_SECRET is required in production');
      }
      if (!this.secret) {
        logger.warn('Email receipt signing secret not configured, using default (development only)');
        this.secret = 'dev-email-receipt-signer-secret-min-32-characters-long';
      }
    }
  }

  /**
   * Validate email receipt data format with fuzz-tested constraints.
   */
  private validateReceiptData(data: EmailReceiptData): { valid: boolean; error?: string } {
    // Validate payment ID
    const paymentIdValidation = validatePaymentId(data.paymentId);
    if (!paymentIdValidation.valid) {
      return { valid: false, error: `Payment ID: ${paymentIdValidation.error}` };
    }

    // Validate amount
    const amountValidation = validateAmount(data.amount, 10_000_000);
    if (!amountValidation.valid) {
      return { valid: false, error: `Amount: ${amountValidation.error}` };
    }

    // Validate currency
    if (typeof data.currency !== 'string' || data.currency.length === 0 || data.currency.length > MAX_CURRENCY_LENGTH) {
      return { valid: false, error: 'Invalid currency code' };
    }

    if (!/^[A-Z]{2,10}$/.test(data.currency)) {
      return { valid: false, error: 'Currency must be uppercase letters' };
    }

    // Validate recipient email
    if (typeof data.recipientEmail !== 'string' || data.recipientEmail.length === 0) {
      return { valid: false, error: 'Recipient email cannot be empty' };
    }

    if (data.recipientEmail.length > MAX_EMAIL_LENGTH) {
      return { valid: false, error: 'Recipient email exceeds maximum length' };
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.recipientEmail)) {
      return { valid: false, error: 'Invalid email format' };
    }

    // Validate recipient address
    const recipientAddressValidation = validateEthereumAddress(data.recipientAddress);
    if (!recipientAddressValidation.valid) {
      return { valid: false, error: `Recipient address: ${recipientAddressValidation.error}` };
    }

    // Validate sender address
    const senderAddressValidation = validateEthereumAddress(data.senderAddress);
    if (!senderAddressValidation.valid) {
      return { valid: false, error: `Sender address: ${senderAddressValidation.error}` };
    }

    // Validate timestamp
    const timestampValidation = validateTimestamp(data.timestamp);
    if (!timestampValidation.valid) {
      return { valid: false, error: `Timestamp: ${timestampValidation.error}` };
    }

    // Validate transaction hash
    if (typeof data.transactionHash !== 'string' || data.transactionHash.length === 0) {
      return { valid: false, error: 'Transaction hash cannot be empty' };
    }

    if (data.transactionHash.length > MAX_TX_HASH_LENGTH) {
      return { valid: false, error: 'Transaction hash exceeds maximum length' };
    }

    if (!/^0x[a-fA-F0-9]+$/.test(data.transactionHash) && !/^[a-fA-F0-9]+$/.test(data.transactionHash)) {
      return { valid: false, error: 'Invalid transaction hash format' };
    }

    return { valid: true };
  }

  /**
   * Create canonical payload for consistent signing across systems.
   */
  private createPayload(data: EmailReceiptData): string {
    return [
      'EMAIL-RECEIPT-V1',
      data.paymentId,
      String(data.amount),
      data.currency,
      data.recipientEmail,
      data.recipientAddress,
      data.senderAddress,
      data.timestamp,
      data.transactionHash,
    ].join('\n');
  }

  /**
   * Compute HMAC-SHA256 signature of receipt data.
   */
  private computeSignature(payload: string): string {
    return createHmac('sha256', this.secret).update(payload, 'utf8').digest('hex');
  }

  /**
   * Sign an email receipt with validation of all input data.
   */
  sign(data: EmailReceiptData, now: string = new Date().toISOString()): SignedEmailReceipt {
    const validation = this.validateReceiptData(data);
    if (!validation.valid) {
      logger.error('Email receipt validation failed', {
        error: validation.error,
        paymentId: data.paymentId,
      });
      throw new Error(`Email receipt validation failed: ${validation.error}`);
    }

    const payload = this.createPayload(data);
    const signature = this.computeSignature(payload);

    logger.info('Email receipt signed', {
      paymentId: data.paymentId,
      timestamp: data.timestamp,
    });

    return {
      ...data,
      signature,
      signedAt: now,
    };
  }

  /**
   * Verify a signed email receipt. Returns the receipt if valid, throws if invalid.
   * Validation happens in this order: format, timestamp, then signature.
   */
  verify(receipt: SignedEmailReceipt, now: string = new Date().toISOString()): EmailReceiptData {
    // Validate format
    const validation = this.validateReceiptData(receipt);
    if (!validation.valid) {
      logger.warn('Email receipt format validation failed', {
        error: validation.error,
        paymentId: receipt.paymentId,
      });
      throw new Error(`Email receipt format validation failed: ${validation.error}`);
    }

    // Validate signature format
    if (typeof receipt.signature !== 'string' || receipt.signature.length === 0) {
      throw new Error('Email receipt signature is missing');
    }

    if (!/^[a-f0-9]{64}$/.test(receipt.signature)) {
      throw new Error('Email receipt signature has invalid format');
    }

    // Validate signed timestamp is not too far in the past
    const signedTime = Date.parse(receipt.signedAt);
    const verifyTime = Date.parse(now);
    const ageMs = verifyTime - signedTime;

    if (ageMs < 0) {
      throw new Error('Email receipt signature is from the future');
    }

    if (ageMs > 24 * 60 * 60 * 1000) {
      // 24 hours
      logger.warn('Email receipt signature is too old', {
        paymentId: receipt.paymentId,
        ageHours: Math.round(ageMs / (60 * 60 * 1000)),
      });
      throw new Error('Email receipt signature is too old to verify');
    }

    // Verify signature using timing-safe comparison
    const payload = this.createPayload(receipt);
    const expectedSignature = this.computeSignature(payload);
    const expectedBuffer = Buffer.from(expectedSignature, 'hex');
    const providedBuffer = Buffer.from(receipt.signature, 'hex');

    if (expectedBuffer.length !== providedBuffer.length || !timingSafeEqual(expectedBuffer, providedBuffer)) {
      logger.warn('Email receipt signature verification failed', {
        paymentId: receipt.paymentId,
      });
      throw new Error('Email receipt signature is invalid');
    }

    logger.info('Email receipt verified', {
      paymentId: receipt.paymentId,
    });

    const { signature, signedAt, ...receiptData } = receipt;
    return receiptData;
  }
}

export const emailReceiptSigner = new EmailReceiptSigner();
