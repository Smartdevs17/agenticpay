# 0001: Record architecture decisions

- **Status:** accepted
- **Date:** 2026-11-28

## Context

AgenticPay spans a Next.js frontend, an Express API, Soroban and EVM contracts,
and a growing set of workers and packages. Choices with long reach — a new
payment rail, a data-model change, a cross-cutting dependency — are currently
made in pull requests and issues, then drift out of reach: the reasoning lives
in a thread nobody links to, and a new contributor has no way to tell which
decisions are settled and which are still open.

## Decision

AgenticPay records architecture decisions as Architecture Decision Records in
`docs/adr/`, following the format documented in the
[ADR guide](./README.md): one numbered markdown file per decision, metadata
bullet list (`Status`, `Date`), and `## Context`, `## Decision` and
`## Consequences` sections. A decision starts as `proposed`, becomes `accepted`
when the pull request lands, and is never edited into something new — a changed
mind produces a new record and marks the old one `superseded`.

## Consequences

- Long-reaching choices and their rejected alternatives become greppable and
  linkable, so reviewers can cite a record instead of re-litigating the thread.
- New contributors get the "why" behind the architecture without tribal
  knowledge; the first week no longer means rediscovering the same answers.
- Writing records is a small recurring cost, and stale records are addressed by
  superseding rather than silently editing, which keeps the history honest.
