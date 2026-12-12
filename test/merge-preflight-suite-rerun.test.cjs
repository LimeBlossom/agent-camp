'use strict';

/** nodeSuite reruns only its failing files once: green on the rerun passes and names the flake, a persistent failure
 *  still fails, and a leak is never excused by a rerun. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergePreflight } = loadTs('src/main/mergePreflight.ts');

const git = (...a) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
};
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };

function rig(t, files) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pf-rerun-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', 'main', repo);
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'a.txt', 'a');
  put(repo, 'test-support/tmp-cleanup.cjs', fs.readFileSync(path.join(__dirname, '../test-support/tmp-cleanup.cjs'), 'utf8')); // the leak check's preload
  put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'a');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  for (const [name, text] of Object.entries(files)) put(wt, `test/${name}`, text);
  git('-C', wt, 'add', '.'); git('-C', wt, 'commit', '-qm', 'tests');
  return { tmp, opts: { repo, worktree: wt, branch: 'feat', target: 'main', nodeSuite: true } };
}
const PASS = "require('node:test')('ok', () => {});";
const ALWAYS_FAIL = "require('node:test')('breaks', () => { throw new Error('persistent'); });";
const flaky = (marker) => `const fs = require('fs'); require('node:test')('flips', () => { if (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, 'x'); throw new Error('first run only'); } });`;
const testsCheck = (r) => r.checks.find((c) => c.name === 'tests');

test('a file that fails once and passes on the rerun passes, names the flake and reports it', (t) => {
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'md-pf-marker-')), 'm');
  t.after(() => rmTree(path.dirname(marker)));
  const { opts } = rig(t, { 'a.test.cjs': PASS, 'flaky.test.cjs': flaky(marker) });
  const flakes = [];
  const c = testsCheck(mergePreflight({ ...opts, onSuiteFlake: (f) => flakes.push(f) }));
  assert.equal(c.status, 'pass', c.detail);
  assert.match(c.detail, /flaked, green on a rerun of test\/flaky\.test\.cjs/);
  assert.deepEqual(flakes.map((f) => f.file), ['test/flaky.test.cjs']);
  assert.match(flakes[0].test, /flips/);
});

test('a persistent failure still fails and says the rerun failed too', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS, 'b.test.cjs': ALWAYS_FAIL });
  const flakes = [];
  const c = testsCheck(mergePreflight({ ...opts, onSuiteFlake: (f) => flakes.push(f) }));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /not ok .*breaks/);
  assert.match(c.detail, /rerun of 1 failing file\(s\) also failed/);
  assert.deepEqual(flakes, []);
});

test('only the failing files run again', (t) => {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'md-pf-count-')), 'runs');
  t.after(() => rmTree(path.dirname(log)));
  const counted = (name, body) => `require('fs').appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name + '\n')}); ${body}`;
  const { opts } = rig(t, { 'a.test.cjs': counted('a', PASS), 'b.test.cjs': counted('b', ALWAYS_FAIL) });
  mergePreflight(opts);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').sort(), ['a', 'b', 'b']);
});

/** A clock that reads each value once, then holds the last: runNodeSuite reads it at start and after the first run. */
const clockOf = (...ms) => { let i = 0; return () => ms[Math.min(i++, ms.length - 1)]; };
const BUDGET_SEC = 4;
const { runNodeSuite } = loadTs('src/main/mergePreflight.ts');

test('a spent budget skips the rerun and says so', (t) => {
  const { opts } = rig(t, { 'bad.test.cjs': ALWAYS_FAIL });
  const c = runNodeSuite(opts.worktree, BUDGET_SEC, undefined, undefined, clockOf(0, BUDGET_SEC * 1000));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /rerun of 1 failing file\(s\) skipped: the 4s budget is spent/);
});

test('the rerun gets only the time the first run left', (t) => {
  const hangOnRerun = (marker) => `const fs = require('fs'); require('node:test')('hangs', async () => { if (fs.existsSync(${JSON.stringify(marker)})) await new Promise((r) => setTimeout(r, 2500)); fs.writeFileSync(${JSON.stringify(marker)}, 'x'); throw new Error('first'); });`;
  const marker = path.join(os.tmpdir(), `md-pf-hang-${process.pid}`);
  t.after(() => fs.rmSync(marker, { force: true }));
  const { opts } = rig(t, { 'hang.test.cjs': hangOnRerun(marker) });
  // The fake clock says the first run used all but 1s of the budget; the rerun outlasts 1s but not the full 4s, so only a shrunk budget times it out.
  const c = runNodeSuite(opts.worktree, BUDGET_SEC, undefined, undefined, clockOf(0, (BUDGET_SEC - 1) * 1000));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /rerun of 1 failing file\(s\) also failed: .*timed out/);
});

/** Each file appends its name to a log when it loads, so the log shows how many times the suite ran it. */
const runLog = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pf-guard-'));
  t.after(() => rmTree(dir));
  const log = path.join(dir, 'runs');
  const loads = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0);
  const counted = (body) => `require('fs').appendFileSync(${JSON.stringify(log)}, 'x\\n'); ${body}`;
  return { counted, loads };
};

test('a failing file that also leaks a temp folder is not rerun and still fails on the leak', (t) => {
  const { counted, loads } = runLog(t);
  const leakAndFail = counted("require('node:test')('breaks', () => { require('node:fs').mkdirSync(require('node:path').join(require('node:os').tmpdir(), 'md-guard-leak-1')); throw new Error('boom'); });");
  const { opts } = rig(t, { 'leak.test.cjs': leakAndFail });
  const c = testsCheck(mergePreflight(opts));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /leaked temp folders.*md-guard-leak-1/);
  assert.doesNotMatch(c.detail, /rerun of/);
  assert.equal(loads(), 1);
});

test('a leak with every test green fails and is not rerun', (t) => {
  const { counted, loads } = runLog(t);
  const { opts } = rig(t, { 'leak.test.cjs': counted("require('node:test')('ok', () => { require('node:fs').mkdirSync(require('node:path').join(require('node:os').tmpdir(), 'md-guard-leak-2')); });") });
  const c = testsCheck(mergePreflight(opts));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /leaked temp folders.*md-guard-leak-2/);
  assert.equal(loads(), 1);
});

test('a timed out run is not rerun', (t) => {
  const { counted, loads } = runLog(t);
  const { opts } = rig(t, { 'hang.test.cjs': counted("require('node:test')('hangs', async () => { await new Promise((r) => setTimeout(r, 60000)); });") });
  const c = testsCheck(mergePreflight({ ...opts, testTimeoutSec: 1 }));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /timed out after 1s/);
  assert.doesNotMatch(c.detail, /rerun of/);
  assert.equal(loads(), 1);
});

test('a suite whose runner was killed mid-run is not rerun', (t) => {
  const { counted, loads } = runLog(t);
  const { opts } = rig(t, { 'cut.test.cjs': counted("require('node:test')('dies', () => { process.kill(process.ppid, 'SIGKILL'); setTimeout(() => {}, 5000); });") });
  const c = testsCheck(mergePreflight(opts));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /did not report a complete suite: it was killed by signal SIGKILL/);
  assert.doesNotMatch(c.detail, /rerun of/);
  assert.equal(loads(), 1);
});
