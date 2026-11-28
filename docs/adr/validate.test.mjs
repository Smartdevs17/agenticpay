// Pins docs/adr/validate.mjs: the ADR format contract that docs/adr/README.md
// documents, the CLI surface (exit codes, --json, --help) and the GitHub
// Actions observability hooks (::error annotations, $GITHUB_STEP_SUMMARY).
//
// Corpus rules are exercised against throwaway fixture directories; the
// repository's own corpus is validated as shipped. Run by `make test-tooling`
// and .github/workflows/adr-validate.yml. Needs only Node — no install step.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const validator = resolve(repoRoot, 'docs', 'adr', 'validate.mjs');

/** A record that passes every rule; tests override the part under test. */
function adr({ number = '0001', title = 'Use a fixture', status = 'accepted', date = '2026-01-15', body = '' } = {}) {
  return [
    `# ${number}: ${title}`,
    '',
    `- **Status:** ${status}`,
    `- **Date:** ${date}`,
    '',
    '## Context',
    '',
    'Something needs deciding.',
    '',
    '## Decision',
    '',
    'We decide the thing.',
    '',
    '## Consequences',
    '',
    'It works.',
    body,
    '',
  ].join('\n');
}

/** Create a temp directory with the given `<name>: <content>` files. */
function makeCorpus(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'adr-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

/** Run the validator with cwd = the corpus root so logs use short paths. */
function run(corpusRoot, args = ['adr'], env = {}) {
  const result = spawnSync(process.execPath, [validator, ...args], {
    cwd: corpusRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** Assert the run fails with exactly the given `{code, file}` violations. */
function assertViolations(result, expected) {
  assert.equal(result.status, 1, `expected exit 1, got ${result.status}:\n${result.stdout}${result.stderr}`);
  // Violation lines look like "<file>.md:<line> <code>: <message>"; anchored at
  // line start so the "ADR validation:" header never matches.
  const found = [...result.stdout.matchAll(/^(\S+\.md)(?::\d+)? ([\w-]+): /gm)].map(([, file, code]) => `${code} ${file}`);
  assert.deepEqual(found.sort(), expected.map((e) => `${e.code} ${e.file}`).sort());
}

describe('CLI surface', () => {
  test('--help prints usage and exits 0', (t) => {
    for (const flag of ['--help', '-h']) {
      const result = run(makeCorpus(t, { 'adr/0001-x.md': adr() }), [flag]);
      assert.equal(result.status, 0);
      assert.match(result.stdout, /Usage: node docs\/adr\/validate\.mjs/);
      assert.match(result.stdout, /--json/);
      assert.match(result.stdout, /Exit codes:/);
    }
  });

  test('unknown options and extra arguments fail with exit code 2', (t) => {
    for (const args of [['--bogus'], ['adr', 'extra'], ['-x']]) {
      const result = run(makeCorpus(t, { 'adr/0001-x.md': adr() }), args);
      assert.equal(result.status, 2, `expected exit 2 for ${args.join(' ')}`);
      assert.match(result.stderr, /adr-validate:/);
      assert.match(result.stderr, /Usage: node docs\/adr\/validate\.mjs/);
    }
  });

  test('exit codes: 0 valid corpus, 1 violations, 2 unreadable directory', (t) => {
    assert.equal(run(makeCorpus(t, { 'adr/0001-x.md': adr() })).status, 0);
    assert.equal(run(makeCorpus(t, { 'adr/0001-x.md': 'not a valid record' })).status, 1);
    assert.equal(run(makeCorpus(t, {}), ['missing-dir']).status, 2);
  });

  test('--json prints a machine-readable report and no human log lines', (t) => {
    const result = run(makeCorpus(t, { 'adr/0001-x.md': adr({ status: 'accepted' }) }), ['adr', '--json']);
    assert.equal(result.status, 0);
    assert.doesNotMatch(result.stdout, /ADR validation:|✓/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.errors.length, 0);
    assert.equal(report.ignored, 0);
    assert.equal(report.records.length, 1);
    assert.equal(report.records[0].status, 'accepted');
    assert.equal(report.records[0].date, '2026-01-15');
    assert.equal(report.records[0].number, '0001');
    assert.equal(report.records[0].title, 'Use a fixture');
  });

  test('--json reports violations with stable codes and still exits 1', (t) => {
    const result = run(makeCorpus(t, { 'adr/0001-x.md': adr({ status: 'accepetd' }) }), ['adr', '--json']);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.deepEqual(
      report.errors.map((e) => e.code),
      ['status'],
    );
    assert.match(report.errors[0].message, /unknown status "accepetd"/);
    assert.equal(report.errors[0].file, 'adr/0001-x.md');
    assert.equal(report.errors[0].line, 3);
  });

  test('--json reports a fatal unreadable directory with exit code 2', (t) => {
    const result = run(makeCorpus(t, {}), ['does-not-exist', '--json']);
    assert.equal(result.status, 2);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.match(report.fatal, /cannot read/);
  });
});

describe('the repository corpus as shipped', () => {
  test('passes validation and lists every record', (t) => {
    const shipped = spawnSync(process.execPath, [validator, '--json'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(shipped.status, 0, shipped.stdout + shipped.stderr);
    const report = JSON.parse(shipped.stdout);
    assert.equal(report.ok, true);
    assert.deepEqual(report.errors, []);
    assert.ok(report.records.length >= 2, 'the seed records are present');
    assert.deepEqual(
      report.records.map((r) => r.number),
      report.records.map((r) => r.number).sort(),
    );
    assert.equal(report.ignored, 2, 'README.md and template.md are ignored, not flagged');
  });

  test('default directory resolves next to the script, not the cwd', (t) => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'adr-cwd-'));
    t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
    const result = spawnSync(process.execPath, [validator], { cwd: elsewhere, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /2 record\(s\)/);
    assert.match(result.stdout, /docs\/adr/);
  });
});

describe('corpus rules', () => {
  test('a well-formed corpus passes with a summary line', (t) => {
    const result = run(
      makeCorpus(t, {
        'adr/0001-first.md': adr({ number: '0001', title: 'First' }),
        'adr/0002-second.md': adr({ number: '0002', title: 'Second', status: 'proposed' }),
        'adr/README.md': '# ADR guide\n',
        'adr/template.md': '# <NNNN>: <Title>\n',
      }),
    );
    assert.equal(result.status, 0);
    assert.match(result.stdout, /ADR validation: adr — 2 record\(s\), 2 ignored file\(s\)/);
    assert.match(result.stdout, /✓ 2 ADR\(s\) valid/);
  });

  test('files that are neither records nor known helpers are rejected', (t) => {
    assertViolations(
      run(
        makeCorpus(t, {
          'adr/0001-yes.md': adr(),
          'adr/0002_Fail.md': adr({ number: '0002' }),
          'adr/12-short.md': adr({ number: '0012' }),
          'adr/0003-Uppercase.md': adr({ number: '0003' }),
        }),
      ),
      [
        { code: 'filename', file: 'adr/0002_Fail.md' },
        { code: 'filename', file: 'adr/12-short.md' },
        { code: 'filename', file: 'adr/0003-Uppercase.md' },
      ],
    );
  });

  test('duplicate numbers and numbering gaps are named exactly', (t) => {
    assertViolations(
      run(
        makeCorpus(t, {
          // Sorted order makes 0001-first.md canonical; the later file is flagged.
          'adr/0001-first.md': adr(),
          'adr/0001-copy.md': adr({ title: 'Copy' }),
          'adr/0003-skips-two.md': adr({ number: '0003' }),
        }),
      ),
      [
        { code: 'duplicate-number', file: 'adr/0001-first.md' },
        { code: 'number-sequence', file: 'adr/0003-skips-two.md' },
      ],
    );
    assert.match(
      run(makeCorpus(t, { 'adr/0002-starts-late.md': adr({ number: '0002' }) })).stdout,
      /must start at 0001/,
    );
    assert.match(
      run(
        makeCorpus(t, {
          'adr/0001-first.md': adr(),
          'adr/0003-third.md': adr({ number: '0003' }),
        }),
      ).stdout,
      /gap: 0002 is missing/,
    );
  });

  test('the title must match "# <NNNN>: <Title>" and the filename number', (t) => {
    assertViolations(
      run(
        makeCorpus(t, {
          'adr/0001-no-colon.md': adr().replace('# 0001: Use a fixture', '# Use a fixture'),
          'adr/0002-wrong-number.md': adr({ number: '0002' }).replace('# 0002: Use a fixture', '# 0009: Use a fixture'),
        }),
      ),
      [
        { code: 'title', file: 'adr/0001-no-colon.md' },
        { code: 'title', file: 'adr/0002-wrong-number.md' },
      ],
    );
  });

  test('status metadata is required and constrained to the documented vocabulary', (t) => {
    assertViolations(
      run(
        makeCorpus(t, {
          'adr/0001-missing.md': adr().replace('- **Status:** accepted\n', ''),
          'adr/0002-unknown.md': adr({ number: '0002', status: 'accepetd' }),
          'adr/0003-maybe.md': adr({ number: '0003', status: 'maybe' }),
        }),
      ),
      [
        { code: 'status', file: 'adr/0001-missing.md' },
        { code: 'status', file: 'adr/0002-unknown.md' },
        { code: 'status', file: 'adr/0003-maybe.md' },
      ],
    );
  });

  test('the date must exist, use YYYY-MM-DD and be a real calendar date', (t) => {
    assertViolations(
      run(
        makeCorpus(t, {
          'adr/0001-missing.md': adr().replace('- **Date:** 2026-01-15\n', ''),
          'adr/0002-format.md': adr({ number: '0002', date: 'January 15, 2026' }),
          'adr/0003-not-a-day.md': adr({ number: '0003', date: '2026-02-30' }),
          'adr/0004-not-a-month.md': adr({ number: '0004', date: '2026-13-01' }),
        }),
      ),
      [
        { code: 'date', file: 'adr/0001-missing.md' },
        { code: 'date', file: 'adr/0002-format.md' },
        { code: 'date', file: 'adr/0003-not-a-day.md' },
        { code: 'date', file: 'adr/0004-not-a-month.md' },
      ],
    );
  });

  test('each required section must be present, prefix matches allowed', (t) => {
    for (const section of ['Context', 'Decision', 'Consequences']) {
      const corpus = makeCorpus(t, {
        'adr/0001-x.md': adr().replace(new RegExp(`## ${section}[\\s\\S]*?(?=\\n## |$)`), ''),
        'adr/0002-extended.md': adr({
          number: '0002',
          body: `## ${section} and beyond\n\nExtended headings still count.`,
        }),
      });
      const result = run(corpus);
      assert.match(result.stdout, new RegExp(`missing "## ${section}" section`), section);
      assert.doesNotMatch(result.stdout, /0002-extended\.md/, `${section} prefix headings count`);
    }
  });

  test('supersession bookkeeping must match the status', (t) => {
    assertViolations(
      run(
        makeCorpus(t, {
          'adr/0001-old.md': adr({ title: 'Old' }).replace('accepted', 'superseded'),
          'adr/0002-not-superseded.md': adr({ number: '0002' }).replace(
            '- **Date:** 2026-01-15',
            '- **Date:** 2026-01-15\n- **Superseded by:** ADR-0001',
          ),
          'adr/0003-self.md': adr({ number: '0003' }).replace(
            'accepted',
            'superseded\n- **Superseded by:** ADR-0003',
          ),
          'adr/0004-bad-target.md': adr({ number: '0004' }).replace(
            'accepted',
            'superseded\n- **Superseded by:** 0001',
          ),
        }),
      ),
      [
        { code: 'superseded-by', file: 'adr/0001-old.md' },
        { code: 'superseded-by', file: 'adr/0002-not-superseded.md' },
        { code: 'superseded-by', file: 'adr/0003-self.md' },
        { code: 'superseded-by', file: 'adr/0004-bad-target.md' },
      ],
    );
  });

  test('a valid supersession chain passes', (t) => {
    const result = run(
      makeCorpus(t, {
        'adr/0001-old.md': adr({ title: 'Old' })
          .replace('accepted', 'superseded')
          .replace('- **Date:** 2026-01-15', '- **Date:** 2026-01-15\n- **Superseded by:** ADR-0002'),
        'adr/0002-new.md': adr({ number: '0002', title: 'New' }),
      }),
    );
    assert.equal(result.status, 0, result.stdout);
  });

  test('every ADR-NNNN cross-reference must resolve, in metadata and body', (t) => {
    assertViolations(
      run(makeCorpus(t, { 'adr/0001-x.md': adr({ body: 'This extends ADR-0009, which was never written.' }) })),
      [{ code: 'reference', file: 'adr/0001-x.md' }],
    );
    const resolved = run(
      makeCorpus(t, {
        'adr/0001-x.md': adr({ body: 'See ADR-0002 for the follow-up.' }),
        'adr/0002-y.md': adr({ number: '0002', title: 'Follow-up' }),
      }),
    );
    assert.equal(resolved.status, 0, resolved.stdout);
  });

  test('an empty or emptied corpus fails with no-adrs', (t) => {
    const result = run(makeCorpus(t, { 'adr/README.md': '# guide\n' }));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /no-adrs/);
    assert.match(result.stdout, /contains no ADR records/);
  });
});

describe('GitHub Actions observability hooks', () => {
  const broken = (t) =>
    makeCorpus(t, {
      'adr/0001-x.md': adr({ status: 'accepetd' }),
      'adr/0002-y.md': adr({ number: '0002' }).replace('- **Date:** 2026-01-15\n', ''),
    });

  test('violations become ::error annotations under GITHUB_ACTIONS=true', (t) => {
    const result = run(broken(t), ['adr'], { GITHUB_ACTIONS: 'true' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /::error file=adr\/0001-x\.md,line=3::status: unknown status/);
    assert.match(result.stderr, /::error file=adr\/0002-y\.md,line=4::date: missing/);
    assert.doesNotMatch(result.stdout, /::error/);
  });

  test('--json suppresses annotations so stdout stays machine-readable', (t) => {
    const result = run(broken(t), ['adr', '--json'], { GITHUB_ACTIONS: 'true' });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /::error/);
  });

  test('a failing run writes a violation table to $GITHUB_STEP_SUMMARY', (t) => {
    const corpus = broken(t);
    const summaryFile = join(corpus, 'summary.md');
    const result = run(corpus, ['adr'], { GITHUB_STEP_SUMMARY: summaryFile });
    assert.equal(result.status, 1);
    const summary = readFileSync(summaryFile, 'utf8');
    assert.match(summary, /## ADR validation/);
    assert.match(summary, /❌ \*\*2 errors\*\*/);
    assert.match(summary, /\| adr\/0001-x\.md \| 3 \| status \|/);
  });

  test('a successful run writes a per-record table to $GITHUB_STEP_SUMMARY', (t) => {
    const corpus = makeCorpus(t, { 'outer-summary/0001-x.md': adr() });
    const summaryFile = join(corpus, 'summary.md');
    const result = run(corpus, ['outer-summary'], { GITHUB_STEP_SUMMARY: summaryFile });
    assert.equal(result.status, 0);
    const summary = readFileSync(summaryFile, 'utf8');
    assert.match(summary, /✅ \*\*1 ADR valid\*\* \(accepted: 1\)/);
    assert.match(summary, /\| outer-summary\/0001-x\.md \| accepted \| 2026-01-15 \|/);
  });

  test('--no-summary skips the summary even when the hook is available', (t) => {
    const corpus = broken(t);
    const summaryFile = join(corpus, 'summary.md');
    const result = run(corpus, ['adr', '--no-summary'], { GITHUB_STEP_SUMMARY: summaryFile });
    assert.equal(result.status, 1);
    assert.throws(() => readFileSync(summaryFile, 'utf8'), /ENOENT/);
  });
});
