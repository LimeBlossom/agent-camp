'use strict';
// Card 4051: the public sync ran the exported tree's public tests in a temp dir with no node_modules, so a public test that
// loads TypeScript (test/public-sync.test.cjs does, through load-ts) died with "Cannot find module 'typescript'" and every
// sync stopped. The real buildExport links the source checkout's node_modules into the export for the test run and removes
// the link before the export is committed.
require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { createPublicSyncDeps } = loadTs('src/main/publicSync.ts');

const git = (cwd, ...a) => { const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

// buildExport spawns its own `node --test`; inside this test runner the inherited NODE_TEST_CONTEXT would make that child skip its
// files. The export dir is made with mkdtempSync(tmpdir()), so it gets a folder of our own, removed with the test (a red export
// leaves its dir behind otherwise).
function buildIn(t, f) {
  const savedCtx = process.env.NODE_TEST_CONTEXT;
  const savedTmp = process.env.TMPDIR;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'md-public-sync-4051-tmp-'));
  t.after(() => rmTree(scratch));
  delete process.env.NODE_TEST_CONTEXT;
  process.env.TMPDIR = scratch;
  try { return f.deps.buildExport(f.sha); } finally {
    if (savedCtx !== undefined) process.env.NODE_TEST_CONTEXT = savedCtx;
    if (savedTmp !== undefined) process.env.TMPDIR = savedTmp; else delete process.env.TMPDIR;
  }
}

function fixture(t, testBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-public-sync-4051-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(repo, 'test', 'public-needs-dev-dep.test.cjs'), testBody);
  // The source checkout has its dev dependencies installed; the export does not.
  fs.mkdirSync(path.join(repo, 'node_modules', 'devdep'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'devdep', 'index.js'), 'module.exports = 42;\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
  git(repo, 'init', '-q', '-b', 'lime/local');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const deps = createPublicSyncDeps({
    repo, exportScript: path.join(__dirname, '..', 'scripts', 'public-export.sh'), stateFile: path.join(root, 'state.json'), fileCard: () => {}, log: () => {}
  });
  return { repo, deps, sha: git(repo, 'rev-parse', 'HEAD') };
}

test('a public test that needs a dev dependency passes in the export, and no node_modules link is left in it', (t) => {
  const f = fixture(t, "const test = require('node:test'); const assert = require('node:assert/strict');\ntest('dev dep resolves', () => assert.equal(require('devdep'), 42));\n");
  const built = buildIn(t, f);
  assert.equal(built.ok, true, built.detail);
  assert.equal(fs.existsSync(path.join(built.dir, 'node_modules')), false, 'the link is removed before the export is committed');
  assert.equal(git(built.dir, 'status', '--porcelain'), '', 'the export tree is clean');
  assert.ok(!git(built.dir, 'ls-files').split('\n').some((p) => p.startsWith('node_modules')), 'node_modules is not in the export commit');
});

test('a public test that fails for its own reason still stops the sync', (t) => {
  const f = fixture(t, "const test = require('node:test'); const assert = require('node:assert/strict');\ntest('red', () => assert.equal(1, 2));\n");
  const built = buildIn(t, f);
  assert.equal(built.ok, false);
  assert.equal(built.kind, 'tests');
});
