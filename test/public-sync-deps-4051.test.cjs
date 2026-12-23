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
async function buildIn(t, f) {
  const savedCtx = process.env.NODE_TEST_CONTEXT;
  const savedTmp = process.env.TMPDIR;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'md-public-sync-4051-tmp-'));
  t.after(() => rmTree(scratch));
  f.scratch = scratch;
  delete process.env.NODE_TEST_CONTEXT;
  process.env.TMPDIR = scratch;
  try { return await f.deps.buildExport(f.sha); } finally {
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
  return { root, repo, deps, sha: git(repo, 'rev-parse', 'HEAD') };
}

test('a public test that needs a dev dependency passes in the export, and no node_modules link is left in it', async (t) => {
  const f = fixture(t, "const test = require('node:test'); const assert = require('node:assert/strict');\ntest('dev dep resolves', () => assert.equal(require('devdep'), 42));\n");
  const built = await buildIn(t, f);
  assert.equal(built.ok, true, built.detail);
  assert.equal(fs.existsSync(path.join(built.dir, 'node_modules')), false, 'the link is removed before the export is committed');
  assert.equal(git(built.dir, 'status', '--porcelain'), '', 'the export tree is clean');
  assert.ok(!git(built.dir, 'ls-files').split('\n').some((p) => p.startsWith('node_modules')), 'node_modules is not in the export commit');
});

test('a public test that fails for its own reason still stops the sync, and no node_modules link is left in the export', async (t) => {
  // The red test records where devdep resolved from, so the assertion below knows the link was there during the run.
  const seen = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'md-public-sync-4051-seen-')), 'resolved.txt');
  t.after(() => rmTree(path.dirname(seen)));
  const f = fixture(t, "const test = require('node:test'); const assert = require('node:assert/strict');\n"
    + `test('red', () => { require('node:fs').writeFileSync(process.env.PUBLIC_SYNC_SEEN_FILE, require.resolve('devdep')); assert.equal(1, 2); });\n`);
  // The path goes in by env, not into the test body: the export audit rejects a body that carries this machine's tmp path.
  process.env.PUBLIC_SYNC_SEEN_FILE = seen;
  t.after(() => { delete process.env.PUBLIC_SYNC_SEEN_FILE; });
  const built = await buildIn(t, f);
  assert.equal(built.ok, false, built.detail);
  assert.equal(built.kind, 'tests');
  // A red result carries no dir, so find the export under the scratch TMPDIR that buildIn gave mkdtempSync.
  const exports = fs.readdirSync(f.scratch).filter((n) => n.startsWith('camp-tmp-public-sync-')).map((n) => path.join(f.scratch, n, 'export')).filter((d) => fs.existsSync(d));
  assert.equal(exports.length, 1, 'the red run left exactly one export dir to inspect');
  const link = path.join(exports[0], 'node_modules');
  // require.resolve gives the real path; the export has no node_modules of its own, so a resolve at all means the link was there.
  assert.equal(fs.readFileSync(seen, 'utf8'), fs.realpathSync(path.join(f.repo, 'node_modules', 'devdep', 'index.js')), 'devdep resolved through the link during the run');
  assert.throws(() => fs.lstatSync(link), { code: 'ENOENT' }, 'the link is removed after a red run');
});

test('the sync leaves the event loop free while its children run: this process carries every terminal', async (t) => {
  const f = fixture(t, "const test = require('node:test');\ntest('ok', () => {});\n");
  let settled = false;
  const building = buildIn(t, f).finally(() => { settled = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, 'other work ran before the export finished');
  assert.equal((await building).ok, true);
});
