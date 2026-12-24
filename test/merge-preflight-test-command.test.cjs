'use strict';

/** merge_preflight's testCommand: at the time limit everything it started is stopped, and the result says the tests
 *  did not finish, with the last output and the full log's path. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');

const { mergePreflight } = loadTs('src/main/mergePreflight.ts');

const git = (...a) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

function rig(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pf-cmd-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', 'main', repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'a');
  fs.mkdirSync(path.join(repo, 'node_modules'));
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  fs.writeFileSync(path.join(wt, 'b.txt'), 'b');
  git('-C', wt, 'add', '.'); git('-C', wt, 'commit', '-qm', 'b');
  return { tmp, opts: { repo, worktree: wt, branch: 'feat', target: 'main' } };
}

/** A zombie is dead: it holds nothing and only waits to be reaped. */
const alive = (pid) => {
  try { return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
};

test('a testCommand over its time limit is stopped with its children, and the result says it did not finish', { skip: process.platform !== 'linux' }, async (t) => {
  const { tmp, opts } = rig(t);
  const pids = path.join(tmp, 'pids');
  // The shell's own child and grandchild both outlive the limit and hold its output open.
  const testCommand = `echo started-the-tests; sh -c 'sleep 30 & echo $! >> ${pids}; wait' & echo $! >> ${pids}; wait`;
  const r = mergePreflight({ ...opts, testCommand, testTimeoutSec: 2 });
  const check = r.checks.find((c) => c.name === 'tests');
  assert.equal(r.ok, false);
  assert.equal(r.verdict, 'fail');
  assert.equal(check.status, 'fail');
  assert.match(check.detail, /tests did not finish/);
  assert.match(check.detail, /timed out after 2s/);
  assert.match(check.detail, /^started-the-tests$/m);
  const log = /^Full log: (.+)$/m.exec(check.detail);
  assert.ok(log, check.detail);
  assert.match(fs.readFileSync(log[1], 'utf8'), /started-the-tests/);
  const started = fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number);
  assert.equal(started.length, 2);
  await until(() => started.every((pid) => !alive(pid)));
});

test('a testCommand that finishes reports its exit code and output, not a timeout', (t) => {
  const { opts } = rig(t);
  const run = (testCommand) => mergePreflight({ ...opts, testCommand }).checks.find((c) => c.name === 'tests');
  const pass = run('echo fine');
  assert.equal(pass.status, 'pass', pass.detail);
  assert.match(pass.detail, /^echo fine exited 0\nfine$/);
  const fail = run('echo boom >&2; exit 3');
  assert.equal(fail.status, 'fail');
  assert.match(fail.detail, /exited 3\nboom$/);
});
