'use strict';

/** A test process ended by SIGKILL (the runner's group kill, a timeout, the OOM killer) cannot run the preload's exit
 *  handler, so the folders it made with mkdtemp (md-test-home-*, camp-launch-*) stayed in the per-run TMPDIR and the gate
 *  declined every card. The runner removes what the preload recorded for a process that did not clean up after itself. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rmTree = require('../test-support/rm-tree.cjs');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');

const { openSuiteTmp, leakDetail } = loadTs('src/main/suiteTmp.ts');
const ROOT = path.join(__dirname, '..');
const LOAD_TS = path.join(ROOT, 'test-support/load-ts.cjs');

function rig(t) {
  const wt = makeTempDir(t, 'md-suite-killed-wt-');
  fs.mkdirSync(path.join(wt, 'test-support'));
  fs.copyFileSync(path.join(ROOT, 'test-support/tmp-cleanup.cjs'), path.join(wt, 'test-support/tmp-cleanup.cjs'));
  const parent = makeTempDir(t, 'md-suite-killed-parent-');
  const tmp = openSuiteTmp(parent, wt, makeTempDir(t, 'md-suite-killed-real-'));
  const run = (code) => spawnSync(process.execPath, [...tmp.nodeArgs, '-e', code], { env: { ...process.env, ...tmp.env, TMPDIR: tmp.dir }, encoding: 'utf8' });
  return { tmp, run };
}

test('a SIGKILLed process that made a folder with mkdtemp leaves no leak', (t) => {
  const { tmp, run } = rig(t);
  const r = run("require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'camp-launch-'));process.kill(process.pid, 'SIGKILL')");
  assert.equal(r.signal, 'SIGKILL');
  const finished = tmp.finish();
  assert.equal(leakDetail(finished), null);
});

test('a SIGKILLed process that loaded load-ts leaves no md-test-home leak', (t) => {
  const { tmp, run } = rig(t);
  const r = run('require(' + JSON.stringify(LOAD_TS) + ");process.env.HOME.includes('md-test-home-') && process.kill(process.pid, 'SIGKILL')");
  assert.equal(r.signal, 'SIGKILL');
  assert.equal(leakDetail(tmp.finish()), null);
});

test('a plain mkdir the preload cannot see is still reported', (t) => {
  const { tmp, run } = rig(t);
  run("require('node:fs').mkdirSync(require('node:path').join(require('node:os').tmpdir(), 'md-plain-1'));process.kill(process.pid, 'SIGKILL')");
  assert.deepEqual(tmp.finish().leaks, ['md-plain-1']);
});

test('runSnapshot resolves and leaves no camp-merge-suite folder when a test used mkdtemp', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-ledger-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  const g = (...a) => { const r = require('node:child_process').spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
  g('init', '-q', '-b', 'lime/local', repo);
  fs.mkdirSync(path.join(repo, 'test-support'));
  fs.mkdirSync(path.join(repo, 'test'));
  fs.copyFileSync(path.join(__dirname, '..', 'test-support', 'tmp-cleanup.cjs'), path.join(repo, 'test-support', 'tmp-cleanup.cjs'));
  fs.writeFileSync(path.join(repo, 'test', 'ok.test.cjs'), "require('node:test')('ok', () => { require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'md-ledger-')); });\n");
  g('-C', repo, 'add', '-A');
  g('-C', repo, 'commit', '-qm', 'x');
  const head = require('node:child_process').spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  // A private TMPDIR: other suite files run runSnapshot concurrently and make camp-merge-suite folders in the shared one.
  const privTmp = path.join(tmp, 'tmpdir');
  fs.mkdirSync(privTmp);
  const oldTmp = process.env.TMPDIR;
  process.env.TMPDIR = privTmp;
  t.after(() => { if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp; });
  const run = await require('../test-support/load-ts.cjs')('src/main/campMergeSuite.ts').runSnapshot(process.execPath, repo, head, {});
  assert.equal(run.failures.length, 0);
  assert.deepEqual(fs.readdirSync(privTmp).filter((n) => n.startsWith('camp-merge-suite')), []);
});
