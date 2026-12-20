# Transaction search index with signed audit trail

Issue #1748. The mobile app searches the signed-in account's transactions on
the device, so search works offline and the text the user types never leaves
the phone. Every change to the index and every search is written to a signed,
hash-chained audit trail.

## Index (`index.ts`)

`new TransactionSearchIndex({ accountId, signer, now?, events?, maxIndexed?, maxAuditEntries? })`

- `upsert(transaction)` adds or replaces one transaction. Re-indexing identical
  content returns `false` and writes no audit entry.
- `remove(id)` and `rebuild(transactions)` (replace everything from a server
  snapshot; nothing changes if any record is invalid).
- `search(query, { viewerAccountId })` returns
  `{ results, total, nextCursor, queryDigest, auditSeq }`.

Transactions: `id`, `accountId`, `direction` (`incoming` / `outgoing`),
`counterparty`, optional `counterpartyName`, `asset`, `amountMinor` (integer
string), `decimals`, optional `memo`, `status` (`pending` / `completed` /
`failed`) and `createdAt`.

Query: `text`, `status`, `direction`, `asset`, `minAmountMinor`,
`maxAmountMinor`, `from` (inclusive), `to` (exclusive), `limit` (1-100,
default 20) and `cursor`.

- Text is split into lower-case alphanumeric tokens with accents folded.
  Every query token must prefix-match a token from the id, counterparty
  address, counterparty name, asset or memo.
- Results are newest first, with the id as tie-break.
- The cursor is bound to the query digest. Using it with another query gives
  `INVALID_CURSOR`.

Authorization: the index belongs to one account. Records for any other
account are refused (`ACCOUNT_MISMATCH`) and only that account may search
(`NOT_AUTHORIZED`).

Errors are `TransactionSearchError` with `INVALID_TRANSACTION`,
`INVALID_QUERY`, `INVALID_CURSOR`, `ACCOUNT_MISMATCH`, `NOT_AUTHORIZED`,
`INDEX_FULL` (default 10 000 records), `NOT_FOUND` or `AUDIT_FAILED`.

## Audit trail (`audit.ts`)

Each entry has `seq`, `action` (`upsert`, `remove`, `rebuild`, `search`),
`accountId`, `subject` (transaction id, query digest or `*`), `count`, `at`,
`previousDigest`, `digest`, `keyId` and `signature`.

- `digest` is SHA-256 over a fixed field order that includes the previous
  digest, so removing, reordering or editing an entry breaks the chain.
- `signature` is HMAC-SHA256 over the digest with a device key
  (`createHmacAuditSigner(keyId, keyBytes)`, at least 32 bytes, kept in the
  platform keystore). Any object with `keyId`, `sign` and `verify` can be used
  instead, for example a hardware-backed key.
- Searches are recorded by query digest and result count, never by text.
- A change is applied only after its entry is signed. If signing fails the
  call fails with `AUDIT_FAILED` and the index is unchanged.
- Appends are serialised, so concurrent calls get consecutive sequence numbers.
- `drainAudit(seq)` hands entries to an uploader and drops them locally; the
  anchor digest moves with them so the rest still verifies.
- `verifyTransactionAuditTrail(entries, signers, anchorDigest?)` returns
  `{ valid: true }` or the first bad `seq` with `sequence_gap`,
  `chain_broken`, `digest_mismatch`, `unknown_key` or `bad_signature`.

All hashing and signing uses Web Crypto, which React Native gets from a Web
Crypto polyfill.

## Screen (`mobile/src/screens/transaction_search_index.ts`)

`createTransactionSearchScreen({ index, viewerAccountId, pageSize?, onChange? })`
returns `submit(text, filters?)`, `loadMore()` and `clear()`. State moves
through `idle`, `loading`, `results`, `empty` and `error`. Rows show the
counterparty name or a masked address (`GBRP…OX2H`), the memo, a signed
amount formatted exactly from minor units (`-12.50 USDC`), a status label and
the date. A slow earlier query never replaces the results of a newer one.

## Observability

`createTransactionSearchEvents()` writes `transaction_search.*` JSON lines
(`indexed`, `unchanged`, `removed`, `rebuilt`, `searched`, and `rejected` with
a reason) and keeps counters per event and reason. Events carry ids and
counts, never query text.

## Tests

- `mobile/src/features/transaction_search_index/index.test.ts`
- `mobile/src/screens/transaction_search_index.test.ts`
