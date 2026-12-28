import { describe, expect, it } from 'vitest';
import {
  FIAT_ON_RAMP_GENESIS_DIGEST,
  FiatOnRampReceiptError,
  createFiatOnRampReceipt,
  verifyFiatOnRampReceipt,
  verifyFiatOnRampReceiptChain,
  type FiatOnRampReceiptInput,
} from './fiat_on_ramp';

describe('fiat on-ramp receipts', () => {
  const baseInput: FiatOnRampReceiptInput = {
    receiptId: 'rcpt-onramp-1',
    tenantId: 'tenant-hv-01',
    orderId: 'ord-1001',
    provider: 'circle-wire',
    rail: 'fednow',
    tenantTier: 'high_volume',
    fiatCurrency: 'USD',
    fiatAmountMinor: 250_000,
    feeMinor: 750,
    assetCode: 'USDC',
    assetAmountUnits: '2492500000',
    fxRateMicros: 1_000_000,
    destinationAddress: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
    status: 'settled',
    prevDigest: FIAT_ON_RAMP_GENESIS_DIGEST,
    issuedAt: 1_800_000_000,
    issuer: 'fiat-on-ramp-worker',
  };

  it('produces a deterministic SHA-256 digest and detects tampering', async () => {
    const r1 = await createFiatOnRampReceipt(baseInput);
    const r2 = await createFiatOnRampReceipt(baseInput);
    expect(r1.digest).toBe(r2.digest);
    expect(r1.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyFiatOnRampReceipt(r1)).toBe(true);
    expect(await verifyFiatOnRampReceipt({ ...r1, fiatAmountMinor: 250_001 })).toBe(false);
    expect(await verifyFiatOnRampReceipt({ ...r1, feeMinor: 0 })).toBe(false);
    expect(await verifyFiatOnRampReceipt(null)).toBe(false);
  });

  it('validates linked receipt chains and flags broken linkage or mutated entries', async () => {
    const r1 = await createFiatOnRampReceipt(baseInput);
    const r2 = await createFiatOnRampReceipt({
      ...baseInput,
      receiptId: 'rcpt-onramp-2',
      orderId: 'ord-1002',
      prevDigest: r1.digest,
      issuedAt: 1_800_000_060,
    });

    const validResult = await verifyFiatOnRampReceiptChain([r1, r2]);
    expect(validResult.valid).toBe(true);
    expect(validResult.checkedCount).toBe(2);
    expect(validResult.headDigest).toBe(r2.digest);

    // Tamper with second entry's prevDigest
    const broken = await verifyFiatOnRampReceiptChain([
      r1,
      { ...r2, prevDigest: FIAT_ON_RAMP_GENESIS_DIGEST },
    ]);
    expect(broken.valid).toBe(false);
    expect(broken.failedIndex).toBe(1);

    // Tamper with second entry's payload
    const mutated = await verifyFiatOnRampReceiptChain([
      r1,
      { ...r2, assetAmountUnits: '9999999999' },
    ]);
    expect(mutated.valid).toBe(false);
    expect(mutated.failedIndex).toBe(1);
  });

  it('rejects invalid monetary, currency, rail, or digest inputs', async () => {
    await expect(
      createFiatOnRampReceipt({ ...baseInput, fiatAmountMinor: 0 }),
    ).rejects.toThrow(FiatOnRampReceiptError);
    await expect(
      createFiatOnRampReceipt({ ...baseInput, feeMinor: baseInput.fiatAmountMinor }),
    ).rejects.toThrow(FiatOnRampReceiptError);
    await expect(
      createFiatOnRampReceipt({ ...baseInput, fiatCurrency: 'usd' }),
    ).rejects.toThrow(FiatOnRampReceiptError);
    await expect(
      createFiatOnRampReceipt({ ...baseInput, assetAmountUnits: '-100' }),
    ).rejects.toThrow(FiatOnRampReceiptError);
    await expect(
      createFiatOnRampReceipt({ ...baseInput, prevDigest: 'not-a-hex-digest' }),
    ).rejects.toThrow(FiatOnRampReceiptError);
  });
});
