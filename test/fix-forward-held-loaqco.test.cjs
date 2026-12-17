'use strict';

// Card task-20261211081050-loaqco: a fix-forward done (card 4161) that an approval or review gate holds must still record
// the new branch as card.branch, typed and harness-derived. Otherwise the Boss close builds its done from brief/notes, and
// only prose naming the new branch could make the close merge it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleHarnessFfMerge, APPROVAL_PENDING } = loadTs('src/main/harnessFfMerge.ts');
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
const OLD = 'worker/' + ID;
const NEW = 'worker/low2jy-fixfwd';
const WORKER = 'w1';

// The old branch was hand-merged into master; the assignee fixed forward on NEW, which is not merged.
function makeRepo(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-fixfwd-held-'));
  t.after(() => rmTree(tmp));
  const main = path.join(tmp, 'main');
  git('init', '-q', '-b', 'master', main);
  commit(main, 'base.txt', 'base');
  git('-C', main, 'checkout', '-q', '-b', OLD);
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

// An approvalRequired card: every done is held for Lime's approval.
const card = (r, over) => ({
  id: ID, title: 'e2e', assignee: WORKER, status: 'doing', project: 'WWR', brief: 'fix the e2e run',
  steps: [{ title: 'x', kind: 'code' }], branch: OLD, resolvedBranch: OLD, approvalRequired: true,
  merges: [{ sha: r.mergeSha, repo: r.main, target: 'master' }], ...over
});
const done = (r) => ({ act: 'done', to: 'boss', subject: ID + ' done', body: ID + ' done: worktree ' + r.wt + ' branch ' + NEW + ' @ ' + r.head + '\nPassed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31' });
const roster = [{ id: WORKER, name: 'Worker' }];

async function hiveWith(t, r, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-fixfwd-held-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WORKER, name: 'Worker', provider: 'claude', cwd: home });
  // A git runner in the deps makes the merge evaluate in place (ffEvalInPlace), so one routeOnce settles the done.
  hive.setFfMergeDeps({ ...r.deps, git: (cwd, args, input) => { const o = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args], { encoding: 'utf8', input }); return { status: o.status ?? 1, stdout: o.stdout, stderr: o.stderr }; } });
  hive.writeTasks(tasks);
  const post = (name, msg, sender = WORKER) => fs.writeFileSync(path.join(home, 'hive', 'agents', sender, 'outbox', name), JSON.stringify(msg));
  return { hive, post };
}
const cardOf = (hive) => hive.tasks().tasks.find((c) => c.id === ID);
const onMaster = (r, b) => spawnSync('git', ['-C', r.main, 'merge-base', '--is-ancestor', b, 'master']).status === 0;

test('a held fix-forward done still names the new branch as the fix-forward branch', (t) => {
  const r = makeRepo(t);
  const out = handleHarnessFfMerge(WORKER, done(r), [card(r)], r.deps, roster, false, undefined, true);
  assert.ok(out, 'an outcome');
  assert.equal(out.reviewGate, true, JSON.stringify(out));
  assert.equal(out.reason, APPROVAL_PENDING);
  assert.equal(out.branch, NEW);
  assert.equal(out.fixForwardBranch, NEW);
});

test('control: an unheld fix-forward done still offers the new branch', (t) => {
  const r = makeRepo(t);
  const out = handleHarnessFfMerge(WORKER, done(r), [card(r, { approvalRequired: false })], r.deps, roster, false, undefined, true);
  assert.equal(out && out.fixForwardBranch, NEW, JSON.stringify(out));
});

test('through outbox: a fix-forward done held for approval records the new branch as card.branch', async (t) => {
  const r = makeRepo(t);
  const { hive, post } = await hiveWith(t, r, [card(r)]);
  post('w-done.json', done(r));
  hive.routeOnce();
  assert.equal(onMaster(r, NEW), false, 'the held done merged nothing');
  assert.equal(cardOf(hive).branch, NEW);
});

test('through outbox: the Boss close of the held card merges the recorded branch with no prose naming it', async (t) => {
  const r = makeRepo(t);
  const { hive, post } = await hiveWith(t, r, [card(r)]);
  post('w-done.json', done(r));
  hive.routeOnce();
  // The close's synthetic done reads brief/notes/result: they carry the test line the merge gate needs, but none names NEW.
  const queued = []; hive.queueCampSuite = (plan) => { queued.push(plan); };
  post('b-close.json', { to: 'harness', act: 'task-patch', body: { id: ID, status: 'done', approvalRequired: false, result: 'approved by Lime. Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31' } }, 'god');
  hive.routeOnce();
  // The close now queues the Camp suite before merging; the plan it queues names the recorded fix-forward branch.
  assert.equal(queued.length, 1, 'the close queued one suite: ' + JSON.stringify(cardOf(hive)));
  assert.equal(queued[0].branch, NEW, 'the close picked the fix-forward branch with no prose naming it');
});

test('a held done from another worker naming its own branch records nothing', async (t) => {
  const r = makeRepo(t);
  const { hive, post } = await hiveWith(t, r, [card(r, { assignee: 'w2' })]);
  post('w-done.json', done(r));
  hive.routeOnce();
  assert.equal(cardOf(hive).branch, OLD);
});
