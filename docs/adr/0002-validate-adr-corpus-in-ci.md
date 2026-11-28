# 0002: Validate the ADR corpus in CI

- **Status:** accepted
- **Date:** 2026-11-28

## Context

ADR-0001 adopts Architecture Decision Records for this repository. A process
that is only enforced by reviewers' memory degrades the same way the ad-hoc
scripts it replaces do: a record is added with a broken title, a status typo
that no vocabulary knows, a date like `2026-02-30`, or a link to an ADR that
was never written. Two branches can also take the same number, and a deleted
file leaves a numbering hole nobody notices. The repository already pins its
tooling contracts this way — `scripts/workflow-pins.test.mjs` for action pins,
`scripts/docs-index.test.mjs` for the docs index — so ADRs should be no weaker.

## Decision

The corpus is validated by `docs/adr/validate.mjs`, a dependency-free Node
script whose every rule is documented in `docs/adr/README.md` and pinned by
`docs/adr/validate.test.mjs` (run by `make test-tooling`, so the "Repo tooling"
CI job covers it alongside the other repo-policy tests). A path-scoped
workflow, `.github/workflows/adr-validate.yml`, additionally runs the validator
and its tests on every change under `docs/adr/`, surfacing violations as
inline `::error` annotations and a job summary. Contributors run the same check
locally with `make adr-validate`.

A custom validator was chosen over adopting a third-party ADR tool: the rules
we want (sequential numbering, strict metadata, resolvable cross-references)
are small, the repository's meta-tests are plain `node:test` scripts with zero
dependencies, and avoiding a new toolchain keeps the check runnable everywhere
the repo already runs Node.

## Consequences

- Format drift, dangling cross-references and numbering mistakes fail CI with
  a file, line and stable error code instead of surviving until a human reads
  the record.
- The validator is itself tested, so its behaviour cannot silently drift from
  what the guide documents.
- Adding a record stays a copy-edit: any editor, no plugin or toolchain, and
  the same command that fails CI explains the problem locally.
- Future rules (e.g. required deciders, linting record prose) extend one
  script and its tests rather than growing a rulebook nobody executes.
