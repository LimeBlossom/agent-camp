'use strict';

/** A test that leaks a temp folder fails the suite's leak check (card 2057). The runners point TMPDIR at a per-run
 *  folder, preload test-support/tmp-cleanup.cjs, and fail on anything left in that folder or new in the real temp root. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');

const { openSuiteTmp, leakDetail } = loadTs('src/main/suiteTmp.ts');
const { mergePreflight } = loadTs('src/main/mergePreflight.ts');
const ROOT = path.join(__dirname, '..');
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };

function worktreeWithPreload(t) {
  const wt = makeTempDir(t, 'md-suite-tmp-wt-');
  fs.mkdirSync(path.join(wt, 'test-support'));
  fs.copyFileSync(path.join(ROOT, 'test-support/tmp-cleanup.cjs'), path.join(wt, 'test-support/tmp-cleanup.cjs'));
  return wt;
}

test('a folder left in the per-run TMPDIR is reported, and the run folder is removed anyway', (t) => {
  const wt = worktreeWithPreload(t);
  const parent = makeTempDir(t, 'md-suite-tmp-parent-');
  const real = makeTempDir(t, 'md-suite-tmp-real-');
  const tmp = openSuiteTmp(parent, wt, real);
  fs.mkdirSync(path.join(tmp.dir, 'md-leaked-1'));
  const r = tmp.finish();
  assert.deepEqual(r.leaks, ['md-leaked-1']);
  assert.match(leakDetail(r), /left in the per-run TMPDIR.*md-leaked-1/);
  assert.equal(fs.existsSync(tmp.dir), false);
});

test('tool noise in the per-run TMPDIR is not a leak', (t) => {
  const wt = worktreeWithPreload(t);
  const tmp = openSuiteTmp(makeTempDir(t, 'md-suite-tmp-parent-'), wt, makeTempDir(t, 'md-suite-tmp-real-'));
  for (const n of ['node-compile-cache', 'claude-1000', 'com.google.Chrome.AbC123', '.com.google.Chrome.E35X30', 'camp-deps-leases', 'camp-preflight', 'md-load-ts-1000', 'camp-deps-leases-3650617', 'claude-1000-3636596', 'node-compile-cache-3652770']) fs.mkdirSync(path.join(tmp.dir, n));
  assert.deepEqual(tmp.finish().leaks, []);
});

// The child stands in for the merge-eval child: no preload, still holding its rebase scratch when the test file exits.
const HOLDER = `
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-tmp-rebase-' + process.pid + '.x.x-'));
  process.stdout.write('held');
  setTimeout(() => fs.rmSync(d, { recursive: true, force: true }), 500);
`;

test('a test file that exits while a child still holds a rebase scratch waits for it instead of stranding it', (t) => {
  const run = makeTempDir(t, 'md-suite-tmp-run-');
  const file = path.join(makeTempDir(t, 'md-suite-tmp-file-'), 'early.test.cjs');
  fs.writeFileSync(file, `
    const { spawn } = require('node:child_process');
    require('node:test')('returns before its child is done', (t, done) => {
      const child = spawn(process.execPath, ['-e', ${JSON.stringify(HOLDER)}], { stdio: ['ignore', 'pipe', 'ignore'] });
      child.stdout.once('data', () => { child.stdout.destroy(); child.unref(); done(); });
    });
  `);
  const env = { ...process.env, TMPDIR: run };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  const r = spawnSync(process.execPath, ['--require', path.join(ROOT, 'test-support/tmp-cleanup.cjs'), '--test', file], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(fs.readdirSync(run).filter((n) => n.startsWith('camp-tmp-')), []);
});

test('a clean run reports nothing', (t) => {
  const wt = worktreeWithPreload(t);
  const parent = makeTempDir(t, 'md-suite-tmp-parent-');
  const real = makeTempDir(t, 'md-suite-tmp-real-');
  const tmp = openSuiteTmp(parent, wt, real);
  const r = tmp.finish();
  assert.equal(leakDetail(r), null);
});

test('a new Camp-prefixed entry in the real temp root is reported; an old one and a foreign one are not', (t) => {
  const wt = worktreeWithPreload(t);
  const parent = makeTempDir(t, 'md-suite-tmp-parent-');
  const real = makeTempDir(t, 'md-suite-tmp-real-');
  fs.mkdirSync(path.join(real, 'md-old'));
  const tmp = openSuiteTmp(parent, wt, real);
  fs.mkdirSync(path.join(real, 'md-new'));
  fs.mkdirSync(path.join(real, 'systemd-private-x'));
  const r = tmp.finish();
  assert.deepEqual(r.realLeaks, ['md-new']);
});

test('a worktree without the preload is not held to the check', (t) => {
  const wt = makeTempDir(t, 'md-suite-tmp-wt-');
  const parent = makeTempDir(t, 'md-suite-tmp-parent-');
  const tmp = openSuiteTmp(parent, wt, makeTempDir(t, 'md-suite-tmp-real-'));
  fs.mkdirSync(path.join(tmp.dir, 'md-leaked'));
  assert.deepEqual(tmp.nodeArgs, []);
  assert.equal(leakDetail(tmp.finish()), null);
});

test('the preload removes a mkdtemp folder at process exit', (t) => {
  const tmpRoot = makeTempDir(t, 'md-suite-tmp-root-');
  const r = spawnSync(process.execPath, ['--require', path.join(ROOT, 'test-support/tmp-cleanup.cjs'), '-e',
    "const fs=require('fs'),os=require('os'),path=require('path');" +
    "fs.mkdtempSync(path.join(os.tmpdir(),'md-x-'));fs.mkdtemp(path.join(os.tmpdir(),'md-y-'),()=>{});" +
    "fs.promises.mkdtemp(path.join(os.tmpdir(),'md-z-'))"],
  { env: { ...process.env, TMPDIR: tmpRoot }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(tmpRoot), []);
});

const rig = (t, files) => {
  const tmp = makeTempDir(t, 'md-suite-tmp-rig-');
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'wt');
  const git = (...a) => { const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
  git('init', '-q', '-b', 'main', repo);
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'a.txt', 'a');
  put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  put(repo, 'test-support/tmp-cleanup.cjs', fs.readFileSync(path.join(ROOT, 'test-support/tmp-cleanup.cjs'), 'utf8'));
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'a');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  for (const [name, text] of Object.entries(files)) put(wt, 'test/' + name, text);
  git('-C', wt, 'add', '.'); git('-C', wt, 'commit', '-qm', 'tests');
  return { repo, worktree: wt, branch: 'feat', target: 'main', nodeSuite: true };
};
const testsCheck = (r) => r.checks.find((c) => c.name === 'tests');
const TEST = (body) => "const t = require('node:test'); const fs = require('node:fs'), os = require('node:os'), path = require('node:path'); t('x', () => {" + body + "});";

test('nodeSuite fails when two test files leave a same-named folder behind', (t) => {
  const body = TEST("fs.mkdirSync(path.join(os.tmpdir(), 'md-bypass-1'), { recursive: true }); fs.writeFileSync(path.join(os.tmpdir(), 'md-bypass-1', 'f'), 'x')");
  const r = testsCheck(mergePreflight(rig(t, { 'a.test.cjs': body, 'b.test.cjs': body })));
  assert.equal(r.status, 'fail', r.detail);
  assert.match(r.detail, /leaked temp folders.*md-bypass-1.*md-bypass-1/);
});

test('nodeSuite fails when a test leaves a folder behind, and passes when mkdtemp is left to the preload', (t) => {
  const leaky = mergePreflight(rig(t, { 'a.test.cjs': TEST("fs.mkdirSync(path.join(os.tmpdir(), 'md-bypass-1'))") }));
  const bad = testsCheck(leaky);
  assert.equal(bad.status, 'fail', bad.detail);
  assert.match(bad.detail, /leaked temp folders.*md-bypass-1/);
  const tidy = mergePreflight(rig(t, { 'a.test.cjs': TEST("fs.mkdtempSync(path.join(os.tmpdir(), 'md-fine-'))") }));
  assert.equal(testsCheck(tidy).status, 'pass', testsCheck(tidy).detail);
});
