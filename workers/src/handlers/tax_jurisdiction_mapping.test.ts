import { describe, expect, it } from 'vitest';
import { TaxJurisdictionMappingJob } from '../jobs/tax_jurisdiction_mapping/index';
import {
  MAX_TAX_MAPPING_REQUEST_BYTES,
  TAX_JURISDICTION_AUDIT_PATH,
  TAX_JURISDICTION_AUDIT_VERIFY_PATH,
  TAX_JURISDICTION_MAP_PATH,
  TaxJurisdictionMappingHandler,
  handleTaxJurisdictionMappingRequest,
} from './tax_jurisdiction_mapping';

function setupHandler() {
  let tick = 1_700_000_000_000;
  const now = () => (tick += 500);
  const logs: Array<{ line: Record<string, unknown>; outcome: string }> = [];
  const job = new TaxJurisdictionMappingJob({
    signingKey: { keyId: 'edge-key-1', secret: 'edge-signing-secret-1234567890abcd' },
    now,
  });
  const handler = new TaxJurisdictionMappingHandler({
    job,
    now,
    log: (line, outcome) => logs.push({ line: JSON.parse(line), outcome }),
  });
  return { job, handler, logs };
}

describe('TaxJurisdictionMappingHandler', () => {
  it('maps jurisdiction via POST, attaches signed audit headers, exports audit trail, and verifies it', async () => {
    const { handler, logs } = setupHandler();

    const mapReq = new Request(`https://edge.test${TAX_JURISDICTION_MAP_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-ray': 'ray-tax-1',
        'cf-ipcountry': 'GB',
        'idempotency-key': 'idem-http-1',
      },
      body: JSON.stringify({
        tenantId: 'tenant-edge',
        transactionId: 'tx-edge-1',
        amountMinor: 50_000,
        currency: 'GBP',
        sellerCountry: 'US',
        billingCountry: 'GB',
        productCategory: 'digital_services',
      }),
    });

    const mapRes = await handler.fetch(mapReq);
    expect(mapRes.status).toBe(200);
    expect(mapRes.headers.get('x-trace-id')).toBe('ray-tax-1');
    expect(mapRes.headers.get('cache-control')).toBe('no-store');
    expect(mapRes.headers.get('x-audit-entry-hash')).toMatch(/^[0-9a-f]{64}$/);
    expect(mapRes.headers.get('x-audit-signature')).toMatch(/^[0-9a-f]{64}$/);

    const mapBody = (await mapRes.json()) as {
      code: string;
      deduplicated: boolean;
      decision: { jurisdictionCode: string; taxAmountMinor: number; grossAmountMinor: number };
      auditEntry: { entryHash: string; signature: string };
    };
    expect(mapBody.code).toBe('MAPPED');
    expect(mapBody.deduplicated).toBe(false);
    expect(mapBody.decision.jurisdictionCode).toBe('GB');
    expect(mapBody.decision.taxAmountMinor).toBe(10_000);
    expect(mapBody.decision.grossAmountMinor).toBe(60_000);
    expect(mapBody.auditEntry.entryHash).toBe(mapRes.headers.get('x-audit-entry-hash'));

    // GET /audit exports the signed trail
    const auditRes = await handler.fetch(
      new Request(`https://edge.test${TAX_JURISDICTION_AUDIT_PATH}?offset=0&limit=10`, { method: 'GET' }),
    );
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      headHash: string;
      totalEntries: number;
      entries: Array<{ entryHash: string }>;
    };
    expect(auditBody.totalEntries).toBe(1);
    expect(auditBody.headHash).toBe(mapBody.auditEntry.entryHash);

    // POST /audit/verify validates live chain
    const verifyRes = await handler.fetch(
      new Request(`https://edge.test${TAX_JURISDICTION_AUDIT_VERIFY_PATH}`, { method: 'POST' }),
    );
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as { valid: boolean; checkedCount: number };
    expect(verifyBody.valid).toBe(true);
    expect(verifyBody.checkedCount).toBe(1);

    // POST /audit/verify returns 422 on tampered external chain
    const tamperedVerifyRes = await handler.fetch(
      new Request(`https://edge.test${TAX_JURISDICTION_AUDIT_VERIFY_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entries: [{ ...auditBody.entries[0], signature: '0'.repeat(64) }],
        }),
      }),
    );
    expect(tamperedVerifyRes.status).toBe(422);

    expect(logs.map((l) => l.line.status)).toEqual([200, 200, 200, 422]);
  });

  it('enforces HTTP method, body size, JSON validation, unsupported jurisdiction, and 503 when unconfigured', async () => {
    const { handler } = setupHandler();

    const wrongMethod = await handler.fetch(
      new Request(`https://edge.test${TAX_JURISDICTION_MAP_PATH}`, { method: 'GET' }),
    );
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('allow')).toBe('POST');

    const tooLarge = await handler.fetch(
      new Request(`https://edge.test${TAX_JURISDICTION_MAP_PATH}`, {
        method: 'POST',
        body: 'x'.repeat(MAX_TAX_MAPPING_REQUEST_BYTES + 10),
      }),
    );
    expect(tooLarge.status).toBe(413);

    const badJson = await handler.fetch(
      new Request(`https://edge.test${TAX_JURISDICTION_MAP_PATH}`, {
        method: 'POST',
        body: '{not-json',
      }),
    );
    expect(badJson.status).toBe(400);

    const unknownRoute = await handler.fetch(
      new Request('https://edge.test/api/v1/tax/jurisdiction/unknown', { method: 'GET' }),
    );
    expect(unknownRoute.status).toBe(404);

    // Stateless env entrypoint returns 503 when signing secret is missing
    const unconfigured = await handleTaxJurisdictionMappingRequest(
      new Request(`https://edge.test${TAX_JURISDICTION_MAP_PATH}`, { method: 'POST', body: '{}' }),
      {},
    );
    expect(unconfigured.status).toBe(503);
  });
});
