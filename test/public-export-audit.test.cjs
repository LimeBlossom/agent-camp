'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { DENYLIST_ROT13, rot13, auditTree, brandWarnings } = require('../scripts/public-export-audit.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const AUDIT_CLI = path.join(REPO_ROOT, 'scripts', 'public-export-audit.cjs');
const EXPORT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'public-export.sh');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-export-audit-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('audit allows the public repo address and no other use of the login in it', () => {
  // Built from parts so this file holds the login only inside the allowed address.
  const address = 'LimeBlossom/agent-camp';
  const login = address.split('/')[0];
  const leaks = (text) => withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'a.txt'), text);
    return auditTree(dir).length > 0;
  });

  for (const ok of [address, `https://github.com/${address}.git`, `https://github.com/${address}#readme`,
    `https://github.com/${address}/releases`, `'${address}'\n`, `see ${address}.`]) {
    assert.equal(leaks(ok), false, ok);
  }
  for (const bad of [login, `${login}/other-repo`, `${address}-x`, `${address}_x`, `${address}.x`, `${address}.gitx`,
    `x${address}`, address.toLowerCase(), `${address} by ${login}`]) {
    assert.equal(leaks(bad), true, bad);
  }
});

test('audit denylist catches all four terms case-insensitively in contents, escapes, and filenames', () => {
  assert.equal(DENYLIST_ROT13.length, 4);
  const terms = DENYLIST_ROT13.map(rot13);

  for (const term of terms) {
    withTempDir((dir) => {
      // Lowercase, Title/Upper, hyphenated, and escaped-newline variants
      const upper = term.toUpperCase();
      fs.writeFileSync(path.join(dir, 'lower.txt'), `host: ${term}-earlyoom-tune\n`);
      fs.writeFileSync(path.join(dir, 'upper.txt'), `note: ${upper} box\n`);
      fs.writeFileSync(path.join(dir, 'escaped.txt'), `line1\\n${term} telemetry\n`);
      fs.writeFileSync(path.join(dir, `${term}-config.txt`), 'clean body\n');

      const offenders = auditTree(dir);
      assert.equal(offenders.length, 4, `expected 4 hits for ${rot13(term)}, got: ${offenders.join(', ')}`);

      const cli = spawnSync(process.execPath, [AUDIT_CLI, dir], { encoding: 'utf8' });
      assert.notEqual(cli.status, 0, `audit CLI must fail for ${rot13(term)}`);
      assert.match(cli.stderr, /public-export-audit FAILED/);
    });
  }
});

test('audit passes on clean generic host, monitor, and telemetry fixtures', () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'ask-relay.txt'), "id: 'host-earlyoom-tune'\n");
    fs.writeFileSync(path.join(dir, 'syslog.txt'), 'Nov 23 19:31:02 devbox earlyoom[1432]: sending SIGTERM\n');
    fs.writeFileSync(path.join(dir, 'telemetry.txt'), '// games that honour this flag send no telemetry\n');
    fs.writeFileSync(path.join(dir, 'layout.txt'), '// dual-monitor Linux host layout: 3440x1440 ultrawide\n');

    assert.deepEqual(auditTree(dir), []);

    const cli = spawnSync(process.execPath, [AUDIT_CLI, dir], { encoding: 'utf8' });
    assert.equal(cli.status, 0, `expected exit 0, got ${cli.status}: ${cli.stderr}`);
    assert.match(cli.stdout, /public-export-audit OK/);
  });
});

test('public-export.sh fails when the archived tree contains a denylisted identifier', () => {
  withTempDir((dir) => {
    const srcRepo = path.join(dir, 'src');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(srcRepo);
    execFileSync('git', ['-C', srcRepo, 'init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(srcRepo, 'note.txt'), `Host is ${rot13(DENYLIST_ROT13[0])}\n`);
    execFileSync('git', ['-C', srcRepo, 'add', 'note.txt']);
    execFileSync('git', ['-C', srcRepo, 'commit', '-q', '-m', 'seed']);

    const run = spawnSync('bash', [EXPORT_SCRIPT, srcRepo, 'HEAD', outDir], { encoding: 'utf8' });
    assert.notEqual(run.status, 0, 'public-export.sh must exit non-zero on denylisted content');
    assert.match(run.stderr, /public-export-audit FAILED/);
  });
});

test('current repo tree contains no denylisted machine, studio, or telemetry identifiers', () => {
  const offenders = auditTree(REPO_ROOT);
  assert.deepEqual(
    offenders,
    [],
    'scrub denylisted machine/studio/telemetry identifiers from the repo so public exports stay clean'
  );
});

test('research/ is skipped only at the tree root, as the export removes only that one', () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'research'));
    fs.writeFileSync(path.join(dir, 'research', 'x.md'), 'Munder Difflin\n');
    fs.mkdirSync(path.join(dir, 'docs', 'research'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs', 'research', 'x.html'), '<h1>Munder Difflin</h1>\n');

    assert.deepEqual(brandWarnings(dir), ['docs/research/x.html:1: upstream branding outside a credit section']);

    const [term] = DENYLIST_ROT13.map(rot13);
    fs.writeFileSync(path.join(dir, 'research', 'x.md'), term);
    fs.writeFileSync(path.join(dir, 'docs', 'research', 'x.html'), term);
    const offenders = auditTree(dir);
    assert.equal(offenders.length, 1);
    assert.match(offenders[0], /^docs\/research\/x\.html:/);
  });
});

test('upstream branding in public text is a warning, with the credit section exempt', () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'README.md'), [
      '# Camp',
      '<!-- upstream-credit -->',
      'A fork of Munder Difflin.',
      '<!-- /upstream-credit -->',
      'Spec id: munder-difflin/hire@1',
      'Welcome to Munder Difflin',
    ].join('\n'));
    fs.mkdirSync(path.join(dir, 'docs'));
    fs.writeFileSync(path.join(dir, 'docs', 'X.md'), 'parked by Munder Difflin\n');
    fs.mkdirSync(path.join(dir, 'docs', 'hires', 'spec'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs', 'hires', 'spec', 'X.md'), 'Open munderdifflin://hire\nA role for Munder Difflin\n');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'title.ts'), "export const T = 'Munder Difflin';\n");

    assert.deepEqual(brandWarnings(dir).sort(), [
      'README.md:6: upstream branding outside a credit section',
      'docs/X.md:1: upstream branding outside a credit section',
      'docs/hires/spec/X.md:2: upstream branding outside a credit section',
    ]);
    assert.deepEqual(auditTree(dir), [], 'branding never fails the export');

    const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'public-export-audit.cjs'), dir], { encoding: 'utf8' });
    assert.equal(cli.status, 0);
    assert.match(cli.stderr, /WARN README\.md:6/);
  });
});
