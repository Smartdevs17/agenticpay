# Memo attachment normalisation and review queue

## Edge handler (`workers/src/handlers/memo_attachment/index.ts`)

`reviewMemoAttachment(input)` normalises a payment memo into a reviewable model:

- `text` and `return` memos: UTF-8 text up to 28 bytes, flags for control
  characters, bidi overrides, zero width characters, URLs, stray spaces and
  punctuation-heavy payloads
- `id`: 1-20 digits, leading zeros stripped
- `hash`: 32 bytes base64 or 64 hex characters, normalised to `hash:<hex>`
- `none`: empty clean memo

Risk: `reject` for control characters or bidi overrides, `review` for any other
flag, `clean` when no flag is set. Malformed or oversized input throws
`MemoAttachmentError`. Events: `memo_attachment.normalized` and
`memo_attachment.rejected`.

## Backend review queue (`backend/src/webhooks/memo_attachment.ts`)

`MemoAttachmentWebhookReceiver` verifies signed events
(`x-memo-attachment-signature`, `MEMO_ATTACHMENT_WEBHOOK_SECRETS`, 300 s
tolerance) and manages review items:

- `memo.attached`: queue a flagged memo as `pending`
- `memo.decided`: move a pending item to `approved`, `rejected` or `escalated`

Event ids are processed once with `duplicate: true` on replay. Decision on a
non-pending item returns `409 ILLEGAL_TRANSITION`. Custom strategies can be
added with `registerStrategy`. Logs `memo_attachment.*` JSON lines with
counters.

Tests: `workers/src/handlers/memo_attachment/index.test.ts` and
`backend/src/webhooks/__tests__/memo_attachment.test.ts`.
