import { describe, expect, it, vi } from 'vitest';
import {
  runTaxJurisdictionMappingJob,
  type TaxWorkerKv,
} from './tax_jurisdiction_mapping';

function makeKv(): TaxWorkerKv {
  const store = new Map<string, string>();
  return {
    get: async (k) => store.get(k) ?? null,
    put: async (k, v) => {
      store.set(k, v);
    },
  };
}

describe('workers/src/jobs/tax_jurisdiction_mapping (#1753)', () => {
  it('skips tenants excluded by feature flag, retries transient 503, deduplicates via KV, and logs telemetry', async () => {
    const kv = makeKv();
    const logs: string[] = [];
    let calls = 0;

    const items = [
      {
        version: 1,
        jobId: 'job-1',
        idempotencyKey: 'idem-job-1',
        tenantId: 'tenant-enabled',
        paymentId: 'pay-1',
        billingCountry: 'US',
        createdAtMs: 1_700_000_000_000,
      },
      {
        version: 1,
        jobId: 'job-2',
        idempotencyKey: 'idem-job-2',
        tenantId: 'tenant-disabled',
        paymentId: 'pay-2',
        billingCountry: 'DE',
        createdAtMs: 1_700_000_000_000,
      },
    ];

    const postMapping = vi.fn().mockImplementation(async () => {
      calls += 1;
      return calls === 1 ? { status: 503 } : { status: 200 };
    });

    const first = await runTaxJurisdictionMappingJob({
      fetchPending: async () => items,
      getFlagPolicy: () => ({
        enabled: true,
        rolloutPercent: 0,
        allowTenants: ['tenant-enabled'],
        denyTenants: [],
      }),
      postMapping,
      kv,
      sleep: async () => {},
      log: (line) => logs.push(line),
    });

    expect(first).toMatchObject({
      processed: 2,
      mapped: 1,
      duplicates: 0,
      skippedFlagDisabled: 1,
      failed: 0,
    });
    expect(postMapping).toHaveBeenCalledTimes(2); // 1 transient 503 + 1 retry success
    expect(JSON.parse(logs[0])).toMatchObject({
      event: 'tax_jurisdiction_mapping.job',
      mapped: 1,
      skippedFlagDisabled: 1,
    });

    // Replaying the same batch deduplicates job-1 via KV without another POST
    const replay = await runTaxJurisdictionMappingJob({
      fetchPending: async () => items,
      getFlagPolicy: () => ({
        enabled: true,
        rolloutPercent: 0,
        allowTenants: ['tenant-enabled'],
        denyTenants: [],
      }),
      postMapping,
      kv,
      sleep: async () => {},
    });
    expect(replay).toMatchObject({ mapped: 0, duplicates: 1, skippedFlagDisabled: 1 });
    expect(postMapping).toHaveBeenCalledTimes(2);
  });

  it('records permanent 4xx and malformed items as failed without retrying 4xx', async () => {
    const postMapping = vi.fn().mockResolvedValue({ status: 400 });
    const report = await runTaxJurisdictionMappingJob({
      fetchPending: async () => [
        { bad: true },
        {
          version: 1,
          jobId: 'job-bad-400',
          idempotencyKey: 'idem-bad-400',
          tenantId: 'tenant-1',
          paymentId: 'pay-bad',
          createdAtMs: 1_700_000_000_000,
        },
      ],
      getFlagPolicy: () => ({ enabled: true, rolloutPercent: 100, allowTenants: [], denyTenants: [] }),
      postMapping,
      sleep: async () => {},
    });

    expect(report).toMatchObject({ processed: 2, mapped: 0, failed: 2 });
    expect(postMapping).toHaveBeenCalledTimes(1);
  });
});
