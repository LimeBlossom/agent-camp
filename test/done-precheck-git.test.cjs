'use strict';

// runDonePrecheck against real git: the branch is rebased onto the moved target in a throwaway worktree, a conflict and a
// red changed test are refused, a green one is evidence, and the worker's branch and worktree are left as they were.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { runDonePrecheck, DonePrechecks } = loadTs('src/main/donePrecheck.ts');

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
}
function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
/** No throwaway dir under tmpRoot and no worktree but the main one. */
function assertNoLeftovers(f) {
  assert.deepEqual(fs.readdirSync(f.tmpRoot), [], 'the throwaway dir is removed');
  const list = git(f.repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));
  assert.equal(list.length, 1, 'only the main worktree is registered: ' + list.join(', '));
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
const TEST_USING_VALUE = "const test = require('node:test'); const assert = require('node:assert/strict'); test('value', () => { assert.equal(require('../value.cjs'), 1); });";

/** main holds value.cjs = 1; the worker branch adds test/v.test.cjs (passes against 1); each case then moves main. */
function floor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-precheck-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  put(repo, 'value.cjs', 'module.exports = 1;\n');
  put(repo, 'shared.txt', 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'checkout', '-qb', 'worker/x');
  put(repo, 'test/v.test.cjs', TEST_USING_VALUE);
  put(repo, 'shared.txt', 'branch\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'worker');
  const head = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  const tmpRoot = path.join(root, 'tmp');
  fs.mkdirSync(tmpRoot);
  const job = () => ({ repo, branch: 'worker/x', head, target: 'main', targetHead: git(repo, 'rev-parse', 'main'), lane: 'camp' });
  return { root, repo, head, job, tmpRoot };
}

test('a target that moved without touching the branch is clean and the changed test is green evidence', async (t) => {
  const f = floor(t);
  put(f.repo, 'other.txt', 'x\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'unrelated');
  const v = await runDonePrecheck(f.job(), { tmpRoot: f.tmpRoot });
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /rebased clean onto main/);
  assert.match(v.evidence, /# tests 1 # pass 1 # fail 0/);
  assert.equal(git(f.repo, 'rev-parse', 'worker/x'), f.head, 'the worker branch is untouched');
  assertNoLeftovers(f);
});

test('a conflict with the target lets the done through without a test run, and leaves no worktree behind', async (t) => {
  const f = floor(t);
  put(f.repo, 'shared.txt', 'main\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'conflicting');
  const v = await runDonePrecheck(f.job(), { tmpRoot: f.tmpRoot });
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /precheck skipped: conflicts with main/);
  assert.equal(git(f.repo, 'rev-parse', 'worker/x'), f.head);
  assertNoLeftovers(f);
});

test('a changed test that passes on the branch tip but fails after the rebase is refused with its output', async (t) => {
  const f = floor(t);
  put(f.repo, 'value.cjs', 'module.exports = 2;\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'target changes value');
  const v = await runDonePrecheck(f.job(), { tmpRoot: f.tmpRoot });
  assert.match(v.refusal ?? '', /fails its own changed tests \(test\/v\.test\.cjs\)/, 'refused, not let through: ' + v.evidence);
  assert.match(v.refusal, /not ok/);
  assert.match(v.refusal, /# fail 1/);
});

test('done-precheck-git: red at t1, fix lands on target, same head re-sent -> pass', async (t) => {
  const f = floor(t);
  put(f.repo, 'value.cjs', 'module.exports = 2;\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'target breaks value');
  const red = await runDonePrecheck(f.job(), { tmpRoot: f.tmpRoot });
  assert.match(red.refusal, /fails its own changed tests/);
  put(f.repo, 'value.cjs', 'module.exports = 1;\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'target fixes value');
  const green = await runDonePrecheck(f.job(), { tmpRoot: f.tmpRoot });
  assert.equal(green.refusal, null);
  assert.match(green.evidence, /# tests 1 # pass 1 # fail 0/);
  assertNoLeftovers(f);
});

test('done-precheck-git: stub test file that sleeps, timeout injected to 1 s -> unrunnable, no done-precheck-* dir left, git worktree list has only the main tree, no grandchild pid alive', async (t) => {
  const f = floor(t);
  const pidFile = path.join(f.root, 'grandchild.pid');
  git(f.repo, 'checkout', '-q', 'worker/x');
  put(f.repo, 'test/slow.test.cjs', [
    "const test = require('node:test');",
    "const { spawn } = require('node:child_process');",
    "const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });",
    "require('node:fs').writeFileSync(" + JSON.stringify(pidFile) + ", String(c.pid));",
    "test('slow', () => new Promise((r) => setTimeout(r, 120000)));"
  ].join('\n'));
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'slow test');
  const head = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'checkout', '-q', 'main');
  const started = Date.now();
  const v = await runDonePrecheck({ ...f.job(), head }, { tmpRoot: f.tmpRoot, testTimeoutMs: 1000 });
  assert.ok(Date.now() - started < 60_000, 'the run was cut at its timeout');
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /not run: timed out/);
  assertNoLeftovers(f);
  assert.ok(fs.existsSync(pidFile), 'the slow test file started its subprocess before the timeout');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
  const left = alive(pid);
  if (left) process.kill(pid, 'SIGKILL');
  assert.equal(left, false, 'the test file\'s own subprocess died with the group');
});

test('done-precheck-git: add fails (bad head) -> no dir, no worktree entry', async (t) => {
  const f = floor(t);
  const v = await runDonePrecheck({ ...f.job(), head: '0123456789abcdef0123456789abcdef01234567' }, { tmpRoot: f.tmpRoot });
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /precheck skipped/);
  assertNoLeftovers(f);
});

test(`done-precheck-git: leave a registered worktree under a done-precheck-* dir with old mtime, construct a new doneprecheck -> pruned + dir gone, next run's add succeeds and verdict is real (not "setup fails")`, async (t) => {
  const f = floor(t);
  const stale = path.join(f.tmpRoot, 'done-precheck-stale');
  fs.mkdirSync(stale);
  git(f.repo, 'worktree', 'add', '-q', '--detach', path.join(stale, 'wt'), f.head);
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(stale, old, old);
  new DonePrechecks(async () => ({ refusal: null, evidence: null }), 1, () => {}, { tmpRoot: f.tmpRoot });
  assert.deepEqual(fs.readdirSync(f.tmpRoot), [], 'Camp start removed the stale dir');
  put(f.repo, 'value.cjs', 'module.exports = 2;\n');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-qm', 'target breaks value');
  const v = await runDonePrecheck(f.job(), { tmpRoot: f.tmpRoot });
  assert.match(v.refusal ?? '', /fails its own changed tests/, 'a real verdict, not "setup fails": ' + v.evidence);
  assertNoLeftovers(f);
});

test('constructing DonePrechecks (Camp start) removes the dirs of dead runs at any age and keeps a live run\'s', (t) => {
  const f = floor(t);
  const { campTempDir, campTempPrefix } = loadTs('src/main/campTempDir.ts');
  const live = path.basename(campTempDir('done-precheck', f.tmpRoot));
  const dead = campTempPrefix('done-precheck', { pid: 2 ** 22 + 1, start: '1', pidns: null }) + 'dead11';
  fs.mkdirSync(path.join(f.tmpRoot, dead));
  const legacy = 'done-precheck-old';
  fs.mkdirSync(path.join(f.tmpRoot, legacy, 'wt'), { recursive: true });
  new DonePrechecks(async () => ({ refusal: null, evidence: null }), 1, () => {}, { tmpRoot: f.tmpRoot });
  assert.deepEqual(fs.readdirSync(f.tmpRoot), [live], 'the dead and the unheld legacy dirs went at once, with no age wait; the live one stayed');
});
