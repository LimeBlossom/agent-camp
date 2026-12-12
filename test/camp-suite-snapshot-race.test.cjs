'use strict';

require('../test-support/fixture-identity.cjs');

// Snapshots of one repo run side by side (candidate and base): git steps on the repo never overlap, core.bare is restored on every path, and setup time is reported.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { runSnapshot, withRepoGitLock } = loadTs('src/main/campMergeSuite.ts');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};
const worktreeCount = (repo) => git('-C', repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-snaprace-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  git('init', '-q', '-b', 'lime/local', repo);
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  const base = git('-C', repo, 'rev-parse', 'HEAD');
  commit(repo, 'feature.txt', 'feature\n');
  return { repo, base, head: git('-C', repo, 'rev-parse', 'HEAD') };
}

test('real snapshots of one repo run side by side and leave it clean with core.bare false', async (t) => {
  const { repo, base, head } = fixture(t);
  const flips = [];
  const options = { onCoreBareRestored: (info) => flips.push(info) };
  const runs = await Promise.all([
    runSnapshot(process.execPath, repo, head, options),
    runSnapshot(process.execPath, repo, base, { ...options, failOnLeak: false }),
    runSnapshot(process.execPath, repo, head, options),
    runSnapshot(process.execPath, repo, base, { ...options, failOnLeak: false }),
  ]);
  for (const run of runs) { assert.equal(run.failures.length, 0); assert.equal(run.tests, 1); }
  assert.deepEqual(flips, []);
  assert.equal(git('-C', repo, 'config', '--bool', 'core.bare'), 'false');
  assert.equal(worktreeCount(repo), 1);
});

test('git steps on one repo never overlap, and a failing step does not stop the next', async () => {
  let active = 0;
  let peak = 0;
  const step = async () => { active += 1; peak = Math.max(peak, active); await sleep(20); active -= 1; };
  await Promise.all([
    withRepoGitLock('/r', step),
    withRepoGitLock('/r', async () => { await step(); throw new Error('step failed'); }).catch(() => undefined),
    withRepoGitLock('/r', step),
  ]);
  assert.equal(peak, 1);
  assert.equal(await withRepoGitLock('/r', async () => 'ran'), 'ran');
});

test('a snapshot that flips core.bare and then throws still restores it and removes its worktree', async (t) => {
  const { repo, head } = fixture(t);
  const flips = [];
  await assert.rejects(runSnapshot(process.execPath, repo, head, {
    onCoreBareRestored: (info) => flips.push(info),
    onSnapshotSetup: () => { git('-C', repo, 'config', 'core.bare', 'true'); throw new Error('boom'); },
  }), /boom/);
  assert.equal(git('-C', repo, 'config', '--bool', 'core.bare'), 'false');
  assert.equal(flips.length, 1);
  assert.equal(flips[0].restored, true);
  assert.equal(worktreeCount(repo), 1);
});

test('a snapshot reports its setup time once the worktree is added', async (t) => {
  const { repo, head } = fixture(t);
  const setups = [];
  await runSnapshot(process.execPath, repo, head, { onSnapshotSetup: (info) => setups.push(info) });
  assert.equal(setups.length, 1);
  assert.equal(setups[0].repo, repo);
  assert.equal(setups[0].revision, head);
  assert.ok(Number.isFinite(setups[0].setupMs) && setups[0].setupMs >= 0);
});
