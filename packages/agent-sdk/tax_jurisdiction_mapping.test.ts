import { describe, expect, it, vi } from 'vitest';
import {
  buildTaxJurisdictionRequest,
  resolveTaxJurisdiction,
  SdkTaxJurisdictionError,
  TAX_JURISDICTION_FLAG_HEADER,
} from './tax_jurisdiction_mapping';

describe('agent-sdk tax jurisdiction mapping client (#1746)', () => {
  it('short-circuits without network I/O when SDK featureFlagEnabled is false', async () => {
    const fetcher = vi.fn();
    const res = await resolveTaxJurisdiction(
      'tenant-1',
      { billingCountry: 'US' },
      { featureFlagEnabled: false, fetcher: fetcher as unknown as typeof fetch },
    );
    expect(res).toMatchObject({ enabled: false, reason: 'sdk_flag_disabled', jurisdiction: null });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('sends feature flag header and parses resolved jurisdiction responses', async () => {
    const req = buildTaxJurisdictionRequest(
      'tenant-1',
      { billingCountry: 'US', billingSubdivision: 'NY' },
      { baseUrl: 'https://api.agenticpay.dev', apiKey: 'sk_test', traceId: 'tr-99' },
    );
    expect(req.url).toBe('https://api.agenticpay.dev/api/v1/tax/jurisdiction/resolve');
    expect(req.headers[TAX_JURISDICTION_FLAG_HEADER]).toBe('true');
    expect(req.headers['X-Trace-Id']).toBe('tr-99');

    const response = await resolveTaxJurisdiction(
      'tenant-1',
      { billingCountry: 'US', billingSubdivision: 'NY' },
      {
        fetcher: (async () =>
          new Response(
            JSON.stringify({
              data: {
                enabled: true,
                flag: 'tax_jurisdiction_mapping',
                reason: 'rollout_included',
                jurisdiction: {
                  country: 'US',
                  subdivision: 'NY',
                  code: 'US-NY',
                  source: 'billing_address',
                  regime: 'US_SALES_TAX',
                },
              },
            }),
            { status: 200 },
          )) as typeof fetch,
      },
    );
    expect(response.jurisdiction?.code).toBe('US-NY');
  });

  it('throws SdkTaxJurisdictionError on HTTP errors and malformed JSON', async () => {
    await expect(
      resolveTaxJurisdiction('tenant-1', {}, {
        fetcher: (async () => new Response('err', { status: 500 })) as typeof fetch,
      }),
    ).rejects.toThrow(SdkTaxJurisdictionError);

    await expect(
      resolveTaxJurisdiction('tenant-1', {}, {
        fetcher: (async () => new Response('not-json', { status: 200 })) as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});
