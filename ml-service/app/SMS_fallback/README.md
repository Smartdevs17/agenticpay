# SMS fallback with a single clock abstraction

`ml-service/app/SMS_fallback` (Python) and `backend/src/events/SMS_fallback.ts`
(TypeScript) plan OTP fallback delivery. Both take one injected `Clock`:

- Python: `Clock.now() -> float` unix seconds; `SystemClock` is the only wall
  clock.
- TypeScript: `Clock.nowMs()`; `systemClock` is the only wall clock.

Logic rules:

- start on `sms`, then each fallback channel in order
  (default `voice`, then `email`)
- each attempt is scheduled `retryAfterMs` / `retry_after_seconds` after the
  previous failure
- `maxAttempts` bounds total attempts; `expiryMs` / `expiry_seconds` bounds the
  time since start
- `dueActions()` / `due_actions()` return only actions due at the clock's time
- delivery marks the message `delivered`; stale pending messages become
  `expired`

The TypeScript coordinator emits `sms_fallback.started`, `fallback_planned`,
`delivered`, `exhausted`, `expired` and `due` JSON lines with counters.
Invalid policies, clocks and inputs throw typed errors (`SmsFallbackError`,
`ValueError`).

Tests: `backend/src/events/SMS_fallback.test.ts` and
`ml-service/tests/test_sms_fallback.py`.
