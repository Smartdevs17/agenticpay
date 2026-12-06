# Architecture Decision Records

AgenticPay records architecture decisions as **Architecture Decision Records**
(ADRs): short, numbered markdown files that capture a decision, the context it
was made in, and its consequences. They are the "why" behind the codebase — a
new contributor reads the corpus instead of rediscovering the answers, and
reviewers cite a record instead of re-litigating a thread.

See [0001-record-architecture-decisions.md](./0001-record-architecture-decisions.md)
for the decision to adopt this process and
[0002-validate-adr-corpus-in-ci.md](./0002-validate-adr-corpus-in-ci.md) for the
decision to validate the corpus in CI.

## When to write one

Write an ADR when a choice is expensive to reverse or explains how several
parts fit together: a new payment rail or provider, a data-model or API contract
change, a cross-cutting dependency, a security posture, or a tooling/policy
convention. Implementation details that a single pull request can reverse do
not need one — the commit history is the record for those.

## Writing a record

1. Copy [`template.md`](./template.md) to `docs/adr/<NNNN>-<short-title>.md`,
   taking the next free number (the validator fails on duplicates and gaps).
2. Fill in the title, metadata and sections. Keep the status `proposed` while
   the pull request is open.
3. Run the validator (`make adr-validate`) and let CI do the same.

Never rewrite an accepted record into a different decision: add a new ADR and
mark the old one `superseded` with a `Superseded by:` link. Records link to
each other as `ADR-NNNN`, and every such reference must resolve.

## Format

```markdown
# <NNNN>: <Title>

- **Status:** proposed | accepted | rejected | superseded | deprecated
- **Date:** YYYY-MM-DD

## Context

## Decision

## Consequences
```

- `Status` lifecycle: `proposed` (under review) → `accepted` (landed) or
  `rejected` (declined); `superseded` (replaced by the record named in
  `Superseded by`) or `deprecated` (no longer relevant).
- The `Date` is the day the record was written, in `YYYY-MM-DD`.
- `Superseded by: ADR-NNNN` is required when (and only when) the status is
  `superseded`.

## What the validator enforces

`docs/adr/validate.mjs` checks the corpus on every change to `docs/adr/` and
fails with a file, line and stable code per violation:

| Code               | Rule |
| ------------------ | ---- |
| `filename`         | Every markdown file except `README.md` and `template.md` is named `<NNNN>-kebab-case-title.md`. |
| `duplicate-number` | Two records never share the same number. |
| `number-sequence`  | Numbers are sequential from `0001` with no gaps. |
| `title`            | The first heading is `# <NNNN>: <Title>` and its number matches the filename. |
| `status`           | A `Status` bullet exists and uses a status from the vocabulary above. |
| `date`             | A `Date` bullet exists and is a real calendar date. |
| `section`          | The record has `## Context`, `## Decision` and `## Consequences` sections. |
| `superseded-by`    | `Superseded by` appears exactly when the status is `superseded`, and never points at the record itself. |
| `reference`        | Every `ADR-NNNN` mention resolves to a record in the corpus. |
| `no-adrs`          | The directory actually contains records (a renamed or emptied directory fails). |

## Running the check

```bash
make adr-validate                # or: node docs/adr/validate.mjs
node docs/adr/validate.mjs --json   # machine-readable report
node docs/adr/validate.mjs --help   # full usage and exit codes
```

Exit codes: `0` every ADR is valid, `1` violations found (including an empty
corpus), `2` usage error or unreadable directory.

The unit tests that pin this behaviour live in
[`validate.test.mjs`](./validate.test.mjs) and run with
`make test-tooling`, alongside the repository's other repo-policy tests.

## CI and observability

`.github/workflows/adr-validate.yml` runs on every pull request and push that
touches `docs/adr/**` (and on demand via `workflow_dispatch`). It runs the
validator, then its tests, and wires two observability hooks into the job:

- **Logs** — violations print as `<file>:<line> <code>: <message>` lines, so a
  failure names the exact spot to fix.
- **Annotations** — under GitHub Actions each violation is re-emitted as a
  `::error` workflow command, appearing inline on the pull request diff.
- **Summary** — the job appends a markdown run report (per-record status table
  on success, violation table on failure) to `$GITHUB_STEP_SUMMARY`.

The validator is dependency-free Node (20+), so the workflow needs no install
step and runs in seconds.
