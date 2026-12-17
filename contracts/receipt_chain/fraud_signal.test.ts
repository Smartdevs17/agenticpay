import { describe, expect, it } from 'vitest';
import {
  createFraudSignalReceipt,
  FraudSignalReceiptError,
  verifyFraudSignalReceipt,
} from './fraud_signal';

describe('fraud signal receipts', () => {
  const input = {
    signalId: 'signal-1',
    transactionId: 'tx-1',
    category: 'velocity' as const,
    severity: 'high' as const,
    confidenceBps: 8_750,
    observedAt: 1_800_000_000,
    issuer: 'risk-service',
  };

  it('produces a stable digest and detects receipt mutation', async () => {
    const receipt = await createFraudSignalReceipt(input);
    expect(await verifyFraudSignalReceipt(receipt)).toBe(true);
    expect(await verifyFraudSignalReceipt({ ...receipt, confidenceBps: 100 })).toBe(false);
  });

  it('rejects invalid confidence values', async () => {
    await expect(createFraudSignalReceipt({ ...input, confidenceBps: 10_001 }))
      .rejects.toThrow(FraudSignalReceiptError);
  });
});
