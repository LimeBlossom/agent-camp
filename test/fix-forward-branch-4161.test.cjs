'use strict';

// Card task-20261211051327-4161: a card whose branch was hand-merged is fixed forward on a fresh branch. A done from the
// assignee naming its own new branch merges that branch, not the old merged one, and the harness records it as card.branch.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

const ID = 'task-20261208204806-low2jy';
const OLD = 'grookey/' + ID;
const NEW = 'squirtle/low2jy-e2e3';

function makeRepo(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-fixfwd-'));
  t.after(() => rmTree(tmp));
  const main = path.join(tmp, 'main');
  git('init', '-q', '-b', 'master', main);
  commit(main, 'base.txt', 'base');
  git('-C', main, 'branch', OLD);
  git('-C', main, 'checkout', '-q', OLD);
  commit(main, 'old.txt', 'old work');
  git('-C', main, 'checkout', '-q', 'master');
  git('-C', main, 'merge', '--no-ff', '-q', '-m', 'hand merge', OLD);
  const mergeSha = git('-C', main, 'rev-parse', 'HEAD');
  git('-C', main, 'branch', NEW);
  const wt = path.join(tmp, 'wt');
  git('-C', main, 'worktree', 'add', '-q', wt, NEW);
  commit(wt, 'new.txt', 'fix forward');
  return { main, wt, mergeSha, head: git('-C', wt, 'rev-parse', 'HEAD'), deps: { repos: { GT: main, HoHo: main, Camp: main } } };
}

const card = (r, over) => ({
  id: ID, title: 'e2e', assignee: 'squirtle-abc123', status: 'doing', project: 'WWR', brief: 'b',
  steps: [{ title: 'x', kind: 'code' }], branch: OLD, resolvedBranch: OLD,
  merges: [{ sha: r.mergeSha, repo: r.main, target: 'master' }], ...over
});
const done = (r) => ({ act: 'done', to: 'boss', subject: ID + ' done', body: ID + ' done: worktree ' + r.wt + ' branch ' + NEW + ' @ ' + r.head + '\nPassed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31' });
const roster = [{ id: 'squirtle-abc123', name: 'Squirtle' }];

test('a fix-forward done on a new branch merges that branch and offers it as card.branch', (t) => {
  const r = makeRepo(t);
  const queued = handleHarnessFfMerge('squirtle-abc123', done(r), [card(r)], r.deps, roster, false, undefined, true);
  assert.ok(queued && queued.pendingSuite, 'the new branch is queued for Camp\'s suite, not refused');
  assert.equal(queued.pendingSuite.branch, NEW);
  const p = queued.pendingSuite;
  const evidence = { repo: p.repo, base: p.base, candidate: p.candidate, result: { ok: true, line: 'Camp gate: 31 tests, 0 failed' } };
  const out = handleHarnessFfMerge('squirtle-abc123', done(r), [card(r)], r.deps, roster, false, evidence, false);
  assert.ok(out, 'an outcome');
  assert.equal(out.refused, undefined, JSON.stringify(out));
  assert.equal(out.branch, NEW);
  assert.equal(out.fixForwardBranch, NEW);
});

test('a card whose old branch still holds unmerged work keeps it', (t) => {
  const r = makeRepo(t);
  git('-C', r.main, 'checkout', '-q', OLD);
  commit(r.main, 'more.txt', 'unmerged round 2');
  git('-C', r.main, 'checkout', '-q', 'master');
  const out = handleHarnessFfMerge('squirtle-abc123', done(r), [card(r)], r.deps, roster, false, undefined, true);
  assert.ok(out && out.refused, JSON.stringify(out));
  assert.equal(out.fixForwardBranch, undefined);
});

test('another worker cannot redirect the card to its own branch', (t) => {
  const r = makeRepo(t);
  const out = handleHarnessFfMerge('squirtle-abc123', done(r), [card(r, { assignee: 'grookey-xyz789' })], r.deps, roster, false, undefined, true);
  // Not the card's assignee: the handler refuses the done, and nothing from the foreign branch reaches the target.
  assert.ok(out && out.refused, JSON.stringify(out));
  assert.match(out.reason, /assigned to grookey-xyz789/);
  assert.equal(git('-C', r.main, 'rev-parse', 'master'), r.mergeSha);
  assert.equal(spawnSync('git', ['-C', r.main, 'merge-base', '--is-ancestor', r.head, 'master']).status, 1);
});

// Hive level: the real done path merges the new branch and patches card.branch on the ledger.
async function hiveFloor(t, r) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-fixfwd-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'squirtle-abc123', name: 'Squirtle', provider: 'claude', cwd: home });
  hive.setFfMergeDeps(r.deps);
  hive.writeTasks([{ ...card(r), dependsOn: [], createdAt: '2026-12-11T00:00:00Z' }]);
  return { hive, get: () => hive.tasks().tasks.find((x) => x.id === ID) };
}

test('hive: a fix-forward done merges the new branch and records it as card.branch', async (t) => {
  const r = makeRepo(t);
  const { hive, get } = await hiveFloor(t, r);
  const msg = { ...done(r), from: 'squirtle-abc123' };
  const queued = hive.autoFfMergeOnDone('squirtle-abc123', msg);
  assert.ok(queued && queued.candidate, 'the new branch is queued for the suite');
  const evidence = { repo: queued.repo, base: queued.base, candidate: queued.candidate, result: { ok: true, line: 'Camp gate: 31 tests, 0 failed' } };
  hive.autoFfMergeOnDone('squirtle-abc123', msg, undefined, false, evidence);
  assert.equal(get().branch, NEW);
  assert.equal(git('-C', r.main, 'rev-parse', 'master'), r.head, 'main fast-forwarded to the new branch head');
});

test('hive: a done whose old branch holds unmerged work leaves card.branch alone', async (t) => {
  const r = makeRepo(t);
  git('-C', r.main, 'checkout', '-q', OLD);
  commit(r.main, 'more.txt', 'unmerged round 2');
  git('-C', r.main, 'checkout', '-q', 'master');
  const { hive, get } = await hiveFloor(t, r);
  hive.autoFfMergeOnDone('squirtle-abc123', { ...done(r), from: 'squirtle-abc123' });
  assert.equal(get().branch, OLD);
  assert.equal(git('-C', r.main, 'rev-parse', 'master'), r.mergeSha, 'main did not move');
});
