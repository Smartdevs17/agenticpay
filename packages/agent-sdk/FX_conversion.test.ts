import { describe, expect, it } from 'vitest';
import {
  FxConversionError,
  convertFxAmount,
  createFxConversionRequest,
  deriveFxIdempotencyKey,
  parseFxQuote,
  parseFxRate,
} from './FX_conversion';

const NOW = 1_800_000_000;
const QUOTE = {
  quoteId: 'q_123',
  baseCurrency: 'USD',
  quoteCurrency: 'EUR',
  rate: '0.9215',
  expiresAt: NOW + 60,
};

describe('FX conversion quotes', () => {
  it('converts minor units with exact round-half-up arithmetic', () => {
    expect(convertFxAmount('10000', '0.9215')).toBe(9215n);
    // 1 * 1.5 = 1.5 -> rounds up to 2
    expect(convertFxAmount(1n, '1.5')).toBe(2n);
    // 1 * 1.4999 rounds down to 1
    expect(convertFxAmount(1n, '1.4999')).toBe(1n);
    // Amounts beyond 2^53 stay exact.
    expect(convertFxAmount('90071992547409930', '2')).toBe(180143985094819860n);
    expect(parseFxRate('1.25')).toEqual({ numerator: 125n, denominator: 100n });
  });

  it('rejects negative amounts, zero rates and malformed rates', () => {
    expect(() => convertFxAmount('-1', '1.1')).toThrow(FxConversionError);
    expect(() => convertFxAmount('1.5', '1.1')).toThrow(FxConversionError);
    expect(() => parseFxRate('0')).toThrow(/greater than zero/);
    expect(() => parseFxRate(1.2)).toThrow(FxConversionError);
  });

  it('validates quotes, rejects unknown fields and rejects expired quotes', () => {
    expect(parseFxQuote(QUOTE, NOW)).toEqual(QUOTE);
    expect(() => parseFxQuote({ ...QUOTE, baseCurrency: 'EUR' }, NOW)).toThrow(/must differ/);
    expect(() => parseFxQuote({ ...QUOTE, extra: true }, NOW)).toThrow(/unknown field/);
    expect(() => parseFxQuote(QUOTE, NOW + 60)).toThrow(/expired/);
  });
});

describe('idempotent conversion requests', () => {
  it('derives a stable key for identical inputs and a new key when an input changes', async () => {
    const base = {
      tenantId: 'tenant-1',
      agentId: 'agent-7',
      quoteId: 'q_123',
      sourceAmountMinor: '10000',
      destinationAccountId: 'acct_1',
    };
    const first = await deriveFxIdempotencyKey(base);
    const second = await deriveFxIdempotencyKey({ ...base, sourceAmountMinor: 10000n });
    const changed = await deriveFxIdempotencyKey({ ...base, sourceAmountMinor: '10001' });

    expect(first).toMatch(/^fx_[0-9a-f]{64}$/);
    expect(second).toBe(first);
    expect(changed).not.toBe(first);
  });

  it('builds a request with converted amount and reusable idempotency key', async () => {
    const request = await createFxConversionRequest({
      conversionId: 'conv_1',
      tenantId: 'tenant-1',
      agentId: 'agent-7',
      quote: QUOTE,
      sourceAmountMinor: '10000',
      destinationAccountId: 'acct_1',
      nowSeconds: NOW,
    });

    expect(request).toMatchObject({
      version: 1,
      conversionId: 'conv_1',
      baseCurrency: 'USD',
      quoteCurrency: 'EUR',
      sourceAmountMinor: '10000',
      destinationAmountMinor: '9215',
    });

    const retry = await createFxConversionRequest({
      conversionId: 'conv_1',
      tenantId: 'tenant-1',
      agentId: 'agent-7',
      quote: QUOTE,
      sourceAmountMinor: '10000',
      destinationAccountId: 'acct_1',
      nowSeconds: NOW + 1,
    });
    expect(retry.idempotencyKey).toBe(request.idempotencyKey);

    await expect(createFxConversionRequest({
      conversionId: 'conv_2',
      tenantId: 'tenant-1',
      agentId: 'agent-7',
      quote: QUOTE,
      sourceAmountMinor: '10000',
      destinationAccountId: 'acct_1',
      nowSeconds: NOW + 60,
    })).rejects.toThrow(/expired/);
  });
});
