# Analyst decision manifest

`contracts/receipt_chain/analyst_decision_log.ts` stores analyst decisions in a
hash chain. Each entry commits to the previous digest with Web Crypto SHA-256,
so editing, reordering or deleting a decision is detectable.

`contracts/batch_payout/analyst_decision_log/index.ts` rebases decisions for
one batch payout job into a single manifest:

- decisions are validated (`approve`, `reject`, `hold`, `release`; reject needs
  a reason; matching `batchId`; unique `decisionId`; not later than the
  manifest)
- sorted by `at` then `decisionId` and appended to the chain
- summarized per item: final decision wins, earlier decisions are kept in the
  log
- `manifestDigest` is SHA-256 over the canonical manifest including the log

`verifyAnalystDecisionManifest(manifest)` rechecks the chain, per item
summaries, summary counts, batch ids and the manifest digest. It returns
`{ valid, reasons }` and never throws on tampered data.

`buildAnalystDecisionManifest` emits `analyst_decision_log.manifest_built` or
`analyst_decision_log.manifest_invalid` through an optional `onEvent` hook.

Tests: `contracts/batch_payout/analyst_decision_log/index.test.ts`.
