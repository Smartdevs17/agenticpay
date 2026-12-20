import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SELF_SERVE_BACKOFF_POLICY,
  type SelfServeBackoffTelemetryEvent,
} from '../receipt_chain/backoff_policy';
import { executeBatchPayoutWithBackoff } from './backoff_policy';

describe('contracts/batch_payout/backoff_policy — self-serve payout retries (#1745)', () => {
  it('retries transient RPC_TIMEOUT errors with deterministic backoff and succeeds', async () => {
    const delays: number[] = [];
    const events: SelfServeBackoffTelemetryEvent[] = [];

    const result = await executeBatchPayoutWithBackoff(
      async (attempt) => {
        if (attempt < 3) {
          const err = new Error('rpc timed out') as Error & { code: string };
          err.code = 'RPC_TIMEOUT';
          throw err;
        }
        return { batchId: 'bp-101', status: 'submitted' };
      },
      {
        policy: { ...DEFAULT_SELF_SERVE_BACKOFF_POLICY, baseDelayMs: 500, jitter: 'none' },
        sleep: async (ms) => {
          delays.push(ms);
        },
        onEvent: (e) => events.push(e),
      },
    );

    expect(result).toEqual({
      ok: true,
      value: { batchId: 'bp-101', status: 'submitted' },
      attempts: 3,
      totalWaitedMs: 1500,
    });
    expect(delays).toEqual([500, 1000]);
    expect(events.map((e) => e.event)).toEqual([
      'self_serve_backoff.scheduled',
      'self_serve_backoff.scheduled',
      'self_serve_backoff.succeeded',
    ]);
  });

  it('fails immediately on non-retryable contract errors without sleeping', async () => {
    const delays: number[] = [];
    const events: SelfServeBackoffTelemetryEvent[] = [];

    const result = await executeBatchPayoutWithBackoff(
      async () => {
        const err = new Error('invalid signature') as Error & { code: string };
        err.code = 'INVALID_SIGNATURE';
        throw err;
      },
      {
        sleep: async (ms) => {
          delays.push(ms);
        },
        onEvent: (e) => events.push(e),
      },
    );

    expect(result).toMatchObject({
      ok: false,
      attempts: 1,
      totalWaitedMs: 0,
      finalErrorCode: 'INVALID_SIGNATURE',
    });
    expect(delays).toEqual([]);
    expect(events[0].event).toBe('self_serve_backoff.non_retryable');
  });
});
