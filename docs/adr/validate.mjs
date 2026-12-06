#!/usr/bin/env node
// Validates the Architecture Decision Records under docs/adr.
//
// Every rule and status this script enforces is documented in
// docs/adr/README.md and pinned by docs/adr/validate.test.mjs. Run by
// `make adr-validate`, `make test-tooling` (the tests) and
// .github/workflows/adr-validate.yml (corpus + tests on every ADR change).
//
//   node docs/adr/validate.mjs [dir] [--json] [--no-summary]
//
// Exit codes: 0 every ADR is valid, 1 violations found (includes an empty
// corpus), 2 usage error or unreadable directory.
//
// Observability: violations are logged as `<file>:<line> <code>: <message>`
// lines; under GitHub Actions (GITHUB_ACTIONS=true) each violation is also
// emitted as a `::error` workflow command so it annotates the PR inline; with
// GITHUB_STEP_SUMMARY set, a markdown run summary is appended to it unless
// --no-summary is passed.

import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// <NNNN>-kebab-case-slug.md — the filename carries the ADR number.
const ADR_FILE = /^(?<number>\d{4})-(?<slug>[a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
// First heading: `# <NNNN>: <Title>` and NNNN must match the filename.
const TITLE = /^#\s+(\d{4}):\s*(\S.*)$/;
// Metadata bullet: `- **Label:** value` (Status / Date / Superseded by).
const METADATA = /^-\s+\*\*(?<label>[^*]+):\*\*\s*(?<value>.*)$/;
// Required H2 sections, matched by their first word ("## Context and scope" counts).
const SECTION = /^##\s+(?<text>\S.*)$/;
// Cross-references like ADR-0007 anywhere in a record must resolve.
const REFERENCE = /(?<![A-Za-z])ADR-(?<number>\d{4})(?!\w)/g;

const STATUSES = ['proposed', 'accepted', 'rejected', 'superseded', 'deprecated'];
const REQUIRED_SECTIONS = ['context', 'decision', 'consequences'];
// Non-record files every ADR directory carries; anything else must be a record.
const IGNORED_FILES = new Set(['README.md', 'template.md']);

const USAGE = `Usage: node docs/adr/validate.mjs [options] [dir]

Validate the Architecture Decision Records under docs/adr. Every rule and
status is documented in docs/adr/README.md.

Arguments:
  dir           ADR directory to validate (default: docs/adr next to this script)

Options:
  --json        Print a machine-readable JSON report instead of log lines
  --no-summary  Skip the GitHub Actions step summary ($GITHUB_STEP_SUMMARY)
  -h, --help    Show this help

Exit codes:
  0  every ADR is valid
  1  one or more violations were found (includes an empty corpus)
  2  usage error, or the directory cannot be read`;

function parseArgs(argv) {
  const args = { dir: null, json: false, noSummary: false, help: false };
  for (const arg of argv) {
    if (arg === '--json') args.json = true;
    else if (arg === '--no-summary') args.noSummary = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg.startsWith('-')) {
      throw new Error(`unknown option "${arg}"`);
    } else if (args.dir) {
      throw new Error(`unexpected extra argument "${arg}"`);
    } else {
      args.dir = arg;
    }
  }
  return args;
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/** Path shown in logs/annotations: relative to the cwd when that reads well. */
function displayPath(path, cwd = process.cwd()) {
  const rel = relative(cwd, path);
  return rel.startsWith('..') ? path : rel;
}

/** One violation: repo-relative-ish file, 1-based line, stable code, message. */
function violation(file, line, code, message) {
  return { file: file === null ? null : displayPath(file), line, code, message };
}

function hasSection(headings, wanted) {
  return headings.some((h) => h === wanted || h.startsWith(`${wanted} `) || h.startsWith(`${wanted}:`));
}

/** Parse and check one record. `known` is the set of filename numbers in the corpus. */
function checkRecord(file, known) {
  const errors = [];
  const lines = readFileSync(file, 'utf8').split('\n');
  const name = file.split('/').pop();
  const number = ADR_FILE.exec(name).groups.number;

  // Title: the first non-blank line must be `# <NNNN>: <Title>` and match the filename.
  const titleLine = lines.findIndex((line) => line.trim() !== '');
  const title = titleLine === -1 ? null : TITLE.exec(lines[titleLine]);
  if (!title) {
    errors.push(
      violation(
        file,
        Math.max(titleLine + 1, 1),
        'title',
        `first heading must be "# ${number}: <Title>"`,
      ),
    );
  } else if (title[1] !== number) {
    errors.push(
      violation(file, titleLine + 1, 'title', `title says ADR-${title[1]} but the filename is ${name}`),
    );
  }

  // Metadata bullets: `- **Label:** value` (first occurrence of a label wins).
  const metadata = new Map();
  lines.forEach((line, index) => {
    const match = METADATA.exec(line);
    if (match && !metadata.has(match.groups.label)) {
      metadata.set(match.groups.label, { value: match.groups.value.trim(), line: index + 1 });
    }
  });

  const status = metadata.get('Status');
  if (!status) {
    errors.push(
      violation(
        file,
        titleLine + 3,
        'status',
        'missing "- **Status:** ..." metadata (one of: ' + STATUSES.join(', ') + ')',
      ),
    );
  } else if (!STATUSES.includes(status.value)) {
    errors.push(
      violation(
        file,
        status.line,
        'status',
        `unknown status "${status.value}" (expected one of: ${STATUSES.join(', ')})`,
      ),
    );
  }

  const date = metadata.get('Date');
  if (!date) {
    errors.push(violation(file, titleLine + 4, 'date', 'missing "- **Date:** YYYY-MM-DD" metadata'));
  } else if (!isValidDate(date.value)) {
    errors.push(violation(file, date.line, 'date', `"${date.value}" is not a valid YYYY-MM-DD date`));
  }

  // Supersession bookkeeping must match the status.
  const supersededBy = metadata.get('Superseded by');
  if (status?.value === 'superseded' && !supersededBy) {
    errors.push(
      violation(
        file,
        titleLine + 5,
        'superseded-by',
        'superseded ADRs must point at their replacement with "- **Superseded by:** ADR-NNNN"',
      ),
    );
  } else if (supersededBy && status?.value !== 'superseded') {
    errors.push(
      violation(
        file,
        supersededBy.line,
        'superseded-by',
        `only superseded ADRs may carry "Superseded by" (status is "${status?.value ?? 'missing'}")`,
      ),
    );
  } else if (supersededBy && !/^ADR-\d{4}$/.test(supersededBy.value)) {
    errors.push(
      violation(
        file,
        supersededBy.line,
        'superseded-by',
        `"${supersededBy.value}" is not an ADR reference; use "- **Superseded by:** ADR-NNNN"`,
      ),
    );
  } else if (supersededBy && supersededBy.value === `ADR-${number}`) {
    errors.push(violation(file, supersededBy.line, 'superseded-by', 'an ADR cannot supersede itself'));
  }

  // Required sections, matched by first heading word ("## Context and scope" counts).
  const headings = lines
    .map((line) => SECTION.exec(line))
    .filter(Boolean)
    .map((match) => match.groups.text.trim().toLowerCase());
  for (const wanted of REQUIRED_SECTIONS) {
    if (!hasSection(headings, wanted)) {
      errors.push(violation(file, 1, 'section', `missing "## ${wanted[0].toUpperCase() + wanted.slice(1)}" section`));
    }
  }

  // Every ADR-NNNN cross-reference must resolve to a record in the corpus.
  lines.forEach((line, index) => {
    for (const match of line.matchAll(REFERENCE)) {
      if (!known.has(match.groups.number)) {
        errors.push(
          violation(
            file,
            index + 1,
            'reference',
            `references ADR-${match.groups.number} but no such record exists`,
          ),
        );
      }
    }
  });

  return {
    errors,
    record: {
      file: displayPath(file),
      name,
      number,
      title: title ? title[2].trim() : null,
      status: status && STATUSES.includes(status.value) ? status.value : null,
      date: date && isValidDate(date.value) ? date.value : null,
    },
  };
}

/** Validate a directory of ADRs into { errors, records, ignored, dir }. */
function validateDir(dir) {
  const errors = [];
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    const cause = error.code ?? error.message;
    return { fatal: `cannot read "${displayPath(dir)}": ${cause}`, dir: displayPath(dir) };
  }

  const mdFiles = names.filter((name) => name.toLowerCase().endsWith('.md')).sort();
  const ignored = mdFiles.filter((name) => IGNORED_FILES.has(name));
  const records = [];
  const byNumber = new Map();

  for (const name of mdFiles) {
    const file = join(dir, name);
    if (IGNORED_FILES.has(name)) continue; // README.md / template.md: not records
    const match = ADR_FILE.exec(name);
    if (!match) {
      errors.push(
        violation(
          file,
          1,
          'filename',
          `"${name}" is not an ADR record or a known helper file; rename it to "<NNNN>-kebab-case-title.md"`,
        ),
      );
      continue;
    }
    byNumber.set(match.groups.number, [...(byNumber.get(match.groups.number) ?? []), file]);
    records.push(file);
  }

  const known = new Set(byNumber.keys());

  // Numbers are unique, start at 0001 and have no gaps: a surprise here almost
  // always means a record was deleted or two branches took the same number.
  for (const [number, files] of byNumber) {
    if (files.length > 1) {
      for (const file of files.slice(1)) {
        errors.push(
          violation(file, 1, 'duplicate-number', `ADR number ${number} is already used by ${displayPath(files[0])}`),
        );
      }
    }
  }
  const unique = [...byNumber.keys()].sort();
  if (unique.length > 0) {
    if (unique[0] !== '0001') {
      errors.push(
        violation(
          byNumber.get(unique[0])[0],
          1,
          'number-sequence',
          `ADR numbering must start at 0001 (first record here is ${unique[0]})`,
        ),
      );
    }
    for (let i = 1; i < unique.length; i++) {
      const expected = String(Number(unique[i - 1]) + 1).padStart(4, '0');
      if (unique[i] !== expected) {
        errors.push(
          violation(
            byNumber.get(unique[i])[0],
            1,
            'number-sequence',
            `ADR numbering has a gap: ${expected} is missing`,
          ),
        );
      }
    }
  }

  const summaries = [];
  for (const file of records) {
    const result = checkRecord(file, known);
    errors.push(...result.errors);
    summaries.push(result.record);
  }

  if (records.length === 0) {
    errors.push(
      violation(
        null,
        null,
        'no-adrs',
        `"${displayPath(dir)}" contains no ADR records (expected "<NNNN>-kebab-case-title.md" files; ${[...IGNORED_FILES].join(' and ')} are ignored)`,
      ),
    );
  }

  errors.sort((a, b) => `${a.file}:${a.line}:${a.code}`.localeCompare(`${b.file}:${b.line}:${b.code}`));
  return { errors, records: summaries, ignored: ignored.length, dir: displayPath(dir) };
}

/** Markdown run summary for $GITHUB_STEP_SUMMARY. Best-effort: never fatal. */
function stepSummary(report) {
  const lines = ['## ADR validation', ''];
  if (report.errors.length === 0) {
    const counts = new Map();
    for (const record of report.records) counts.set(record.status, (counts.get(record.status) ?? 0) + 1);
    const breakdown = [...counts].map(([status, n]) => `${status}: ${n}`).join(', ');
    lines.push(`✅ **${report.records.length} ADR${report.records.length === 1 ? '' : 's'} valid** (${breakdown})`, '');
    lines.push('| ADR | Status | Date |', '| --- | ------ | ---- |');
    for (const record of report.records) {
      lines.push(`| ${record.file} | ${record.status} | ${record.date} |`);
    }
  } else {
    lines.push(`❌ **${report.errors.length} error${report.errors.length === 1 ? '' : 's'}** found`, '');
    lines.push('| File | Line | Code | Message |', '| ---- | ---- | ---- | ------- |');
    for (const error of report.errors) {
      const message = error.message.replaceAll('|', '\\|');
      lines.push(`| ${error.file ?? '—'} | ${error.line ?? '—'} | ${error.code} | ${message} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** `::error` workflow commands: GitHub turns these into inline PR annotations. */
function annotations(report) {
  return report.errors.map((error) =>
    error.file && error.line
      ? `::error file=${error.file},line=${error.line}::${error.code}: ${error.message}`
      : `::error::${error.code}: ${error.message}`,
  );
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`adr-validate: ${error.message}\n\n${USAGE}\n`);
    process.exit(2);
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }

  const dir = resolve(args.dir ?? dirname(fileURLToPath(import.meta.url)));
  const report = validateDir(dir);
  report.ok = report.fatal ? false : report.errors.length === 0;

  if (args.json) {
    const { fatal, ...rest } = report;
    process.stdout.write(`${JSON.stringify(fatal ? { ok: false, fatal, dir: report.dir } : rest, null, 2)}\n`);
  } else if (report.fatal) {
    process.stderr.write(`adr-validate: ${report.fatal}\n`);
  } else {
    process.stdout.write(
      `ADR validation: ${report.dir} — ${report.records.length} record(s), ${report.ignored} ignored file(s)\n`,
    );
    for (const error of report.errors) {
      const where = error.file ? `${error.file}${error.line ? `:${error.line}` : ''} ` : '';
      process.stdout.write(`${where}${error.code}: ${error.message}\n`);
    }
    if (report.ok) {
      process.stdout.write(`✓ ${report.records.length} ADR(s) valid\n`);
    } else {
      process.stdout.write(`✗ ${report.errors.length} error(s) found\n`);
    }
  }

  if (!args.noSummary && process.env.GITHUB_STEP_SUMMARY && !report.fatal) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, stepSummary(report));
    } catch (error) {
      process.stderr.write(`adr-validate: warning: could not write the step summary: ${error.message}\n`);
    }
  }
  if (!args.json && process.env.GITHUB_ACTIONS === 'true' && !report.fatal) {
    for (const annotation of annotations(report)) process.stderr.write(`${annotation}\n`);
  }

  process.exit(report.fatal ? 2 : report.ok ? 0 : 1);
}

main();
