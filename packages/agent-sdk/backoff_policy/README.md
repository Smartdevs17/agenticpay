# Shared backoff policy and event retry manifest

`index.ts` defines one validated backoff policy shape:

- `baseDelayMs`, `multiplier`, `maxDelayMs`, `jitter` (`none`, `equal`, `full`), `maxAttempts`
- `computeBackoffDelayMs(policy, attemptsMade, random)` is deterministic; the
  caller passes the jitter value in `[0, 1)`, default `0.5`
- `shouldRetry(policy, attemptsMade)` returns true while attempts remain

`backend/src/events/backoff_policy.ts` is the job manifest built on it:

- `parseRetryJobManifest` validates 1-64 jobs with unique ids and event type
  patterns (`webhook.*` or exact types)
- `planRetry` picks the first matching job and returns:
  - `retry` with `delayMs` and `nextAttemptAtMs`
  - `dead_letter` when `maxAttempts` is spent
  - `unmatched` when no job handles the event type
- `createRetryEvents` logs `events.retry.scheduled`, `events.retry.dead_lettered`
  and `events.retry.unmatched` JSON lines with counters

Tests: `packages/agent-sdk/backoff_policy/index.test.ts` and
`backend/src/events/backoff_policy.test.ts`.
