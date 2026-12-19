# Fiat on-ramp with resumable progress

`createFiatOnRampScreen({ storage, gateway, onEvent, now })` drives
`quote -> kyc -> payment -> escrow -> completed`, saving progress after every
move. `createFiatOnRampScreenModel(progress)` gives the heading, step number,
button label and whether cancel is allowed. Transitions and snapshot validation
are in `contracts/escrow/fiat_on_ramp.ts`.

## Behaviour

- `start` resumes a stored session with the same id instead of replacing it.
- An expired quote is replaced before payment starts; a KYC approval is kept.
- `payment_started` is saved before the provider is called. Until the provider
  confirms or declines, the quote is frozen and cancel is refused.
- `collectPayment` and `fundEscrow` receive a stable idempotency key
  (`<sessionId>:payment`, `<sessionId>:escrow`) and must honour it.
- A corrupt snapshot raises `CORRUPT_PROGRESS`; it is never restarted silently.

## Errors and events

`INVALID_REQUEST`, `ILLEGAL_TRANSITION`, `QUOTE_EXPIRED`, `CORRUPT_PROGRESS`.
`onEvent` receives `fiat_on_ramp.started`, `.resumed`, `.step` and `.failed`
with the session id and step only.

No fiat provider is bundled: implement `OnRampGateway` with the chosen one.
