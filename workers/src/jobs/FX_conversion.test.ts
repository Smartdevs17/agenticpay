import { describe, expect, it, vi } from 'vitest';
import {
  FX_CONVERSION_CHECKPOINT_KEY,
  deliverConversion,
  runFxConversionBatch,
  type FxConversionFeedPage,
  type FxConversionJob,
  type KvLike,
} from './FX_conversion';

const KEY_A = `fx_${'a'.repeat(64)}`;
const KEY_B = `fx_${'b'.repeat(64)}`;

function job(id: string, key: string): FxConversionJob {
  return {
    version: 1,
    conversionId: id,
    idempotencyKey: key,
    tenantId: 'tenant-1',
    agentId: 'agent-1',
    quoteId: `q_${id}`,
    baseCurrency: 'USD',
    quoteCurrency: 'EUR',
    rate: '0.9215',
    sourceAmountMinor: '10000',
    destinationAmountMinor: '9215',
    destinationAccountId: 'acct_1',
    createdAt: 1_800_000_000,
  };
}

function memoryKv(): KvLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

describe('FX conversion delivery job', () => {
  it('delivers every pending item with its idempotency key and advances the cursor', async () => {
    const kv = memoryKv();
    const postConversion = vi.fn(async () => ({ status: 201 }));
    const logs: string[] = [];
    const fetchPage = vi.fn(async (): Promise<FxConversionFeedPage> => ({
      items: [job('c1', KEY_A), job('c2', KEY_B)],
      cursor: null,
    }));

    const summary = await runFxConversionBatch(
      { EDGE_CACHE: kv },
      { fetchPage, postConversion, log: (line) => logs.push(line) },
    );

    expect(summary).toMatchObject({ fetched: 2, delivered: 2, duplicates: 0, failed: 0, retryable: 0 });
    expect(postConversion).toHaveBeenCalledTimes(2);
    expect(postConversion).toHaveBeenCalledWith(expect.objectContaining({ conversionId: 'c1' }), KEY_A);
    expect(postConversion).toHaveBeenCalledWith(expect.objectContaining({ conversionId: 'c2' }), KEY_B);
    expect(kv.store.get(FX_CONVERSION_CHECKPOINT_KEY)).toContain('"cursor":null');
    expect(JSON.parse(logs[0])).toMatchObject({ event: 'fx_conversion.delivery', delivered: 2, failed: 0 });
  });

  it('replays a page after a retryable failure and skips already delivered items', async () => {
    const kv = memoryKv();
    let failB = true;
    const postConversion = vi.fn(async (request: FxConversionJob) => {
      if (request.conversionId === 'c2' && failB) return { status: 503 };
      return { status: 200 };
    });
    const fetchPage = vi.fn(async (): Promise<FxConversionFeedPage> => ({
      items: [job('c1', KEY_A), job('c2', KEY_B)],
      cursor: 'next-page',
    }));
    const sleep = vi.fn(async () => {});

    const first = await runFxConversionBatch(
      { EDGE_CACHE: kv },
      { fetchPage, postConversion, sleep, log: () => {}, maxAttempts: 2 },
    );

    expect(first).toMatchObject({ delivered: 1, failed: 1, retryable: 1, cursor: null });
    expect(kv.store.get(FX_CONVERSION_CHECKPOINT_KEY)).toBeUndefined();
    expect(sleep).toHaveBeenCalledTimes(1);

    failB = false;
    postConversion.mockClear();
    const second = await runFxConversionBatch(
      { EDGE_CACHE: kv },
      { fetchPage, postConversion, sleep, log: () => {} },
    );

    expect(second).toMatchObject({ fetched: 2, delivered: 1, duplicates: 1, failed: 0, cursor: 'next-page' });
    expect(postConversion).toHaveBeenCalledTimes(1);
    expect(postConversion).toHaveBeenCalledWith(expect.objectContaining({ conversionId: 'c2' }), KEY_B);
    expect(kv.store.get(FX_CONVERSION_CHECKPOINT_KEY)).toContain('"cursor":"next-page"');
  });

  it('does not retry permanent 4xx failures and skips them on later runs', async () => {
    const kv = memoryKv();
    const postConversion = vi.fn(async () => ({ status: 422 }));
    const deps = {
      fetchPage: async (): Promise<FxConversionFeedPage> => ({ items: [job('c1', KEY_A)], cursor: null }),
      postConversion,
      sleep: async () => {},
      log: () => {},
    };

    const first = await runFxConversionBatch({ EDGE_CACHE: kv }, deps);
    expect(first).toMatchObject({ delivered: 0, failed: 1, retryable: 0 });
    expect(postConversion).toHaveBeenCalledTimes(1);

    const second = await runFxConversionBatch({ EDGE_CACHE: kv }, deps);
    expect(second).toMatchObject({ failed: 1, retryable: 0 });
    expect(postConversion).toHaveBeenCalledTimes(1);
  });

  it('reports an accepted duplicate from the backend without a second delivery', async () => {
    const kv = memoryKv();
    const record = await deliverConversion(job('c1', KEY_A), { EDGE_CACHE: kv }, {
      postConversion: async () => ({ status: 200, duplicate: true }),
    });
    expect(record).toMatchObject({ status: 'duplicate', attempts: 1 });
    // A later delivery for the same key is skipped from KV.
    const again = await deliverConversion(job('c1', KEY_A), { EDGE_CACHE: kv }, {
      postConversion: async () => {
        throw new Error('should not be called');
      },
    });
    expect(again).toMatchObject({ status: 'duplicate', attempts: 0 });
  });

  it('rejects malformed items without calling the backend', async () => {
    const postConversion = vi.fn();
    const record = await deliverConversion({ ...job('c1', KEY_A), idempotencyKey: 'bad' } as FxConversionJob, {}, { postConversion });
    expect(record).toMatchObject({ status: 'failed', attempts: 0, retryable: false });
    expect(postConversion).not.toHaveBeenCalled();
  });
});
