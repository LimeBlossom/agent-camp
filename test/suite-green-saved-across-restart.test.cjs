'use strict';

require('../test-support/fixture-identity.cjs');

// A Camp restart replays every accepted done. A green suite verdict is saved by base commit and candidate tree,
// so the same code on the same base is not tested again by the next Camp process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const GREEN = 'node --test test/*.test.cjs: 1 tests, 0 failed';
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

function floor(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-suite-green-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'shared.txt', 'base\n');
  git('-C', repo, 'branch', BRANCH);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', wt, BRANCH);
  commit(wt, 'feature.txt', 'feature\n');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  return { repo, scratch, wt, home };
}

/** One Camp process: a new HiveManager on the same hive folder, with its own count of suite runs. */
async function camp(f, verdict = { ok: true, line: GREEN }) {
  const hive = new HiveManager(() => f.home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: f.home, isGod: true });
  hive.setFfMergeDeps({ repos: { Camp: f.repo, GT: path.join(f.home, 'no-gt'), HoHo: path.join(f.home, 'no-hoho') }, scratchRoot: f.scratch });
  const runs = [];
  hive.campSuiteRunner = async (plan) => { runs.push(plan); return verdict; };
  const suite = () => new Promise((resolve) => {
    const head = git('-C', f.repo, 'rev-parse', BRANCH);
    const base = git('-C', f.repo, 'rev-parse', TARGET);
    hive.queueCampSuite({ repo: f.repo, target: TARGET, branch: BRANCH, worktree: f.wt, candidate: head, base }, () => true, resolve);
  });
  const outcomes = () => logText(f.hive).split('\n').filter(Boolean)
    .map((l) => JSON.parse(l)).filter((e) => e.kind === 'suite-finished').map((e) => e.outcome);
  return { runs, suite, outcomes, flush: () => hive.flushWrites?.() };
}

test('a green verdict from one Camp process is reused by the next one for the same base and code', async (t) => {
  const f = floor(t);
  const first = await camp(f);
  const a = await first.suite();
  assert.equal(a.result.ok, true);
  assert.equal(first.runs.length, 1, 'the first process ran the suite');

  const second = await camp(f);
  const b = await second.suite();
  assert.equal(second.runs.length, 0, 'the restarted process did not run the suite again');
  assert.deepEqual(b.result, { ok: true, line: GREEN });
});

test('new code on the branch, or a moved target, runs the suite again', async (t) => {
  const f = floor(t);
  await (await camp(f)).suite();

  commit(f.wt, 'feature.txt', 'feature two\n');
  const afterBranchMove = await camp(f);
  await afterBranchMove.suite();
  assert.equal(afterBranchMove.runs.length, 1, 'a new branch commit is tested');

  commit(f.repo, 'other.txt', 'target moved\n');
  const afterTargetMove = await camp(f);
  await afterTargetMove.suite();
  assert.equal(afterTargetMove.runs.length, 1, 'the same branch on a moved target is tested');
});

test('a red verdict is never saved, so the next process tests the branch again', async (t) => {
  const f = floor(t);
  const red = await camp(f, { ok: false, reason: 'one regression', failing: ['t: x'] });
  const a = await red.suite();
  assert.equal(a.result.ok, false);

  const next = await camp(f);
  await next.suite();
  assert.equal(next.runs.length, 1);
});
