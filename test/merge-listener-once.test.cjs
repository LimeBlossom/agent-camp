'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'fixture' };

const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', dir, ...args], { encoding: 'utf8' }).trim();

function commit(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git(dir, 'add', rel);
  git(dir, 'commit', '-qm', rel);
}

/** A floor whose card branch Camp has just fast-forwarded into the target, with both merge hooks counted. */
async function floor(t, card = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-listener-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home);
  git(repo, 'init', '-q', '-b', TARGET);
  commit(repo, 'base.txt', 'base\n');
  const before = git(repo, 'rev-parse', 'HEAD');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'src/feature.txt', 'feature work\n');
  const head = git(wt, 'rev-parse', 'HEAD');
  git(repo, 'merge', '-q', '--ff-only', BRANCH);

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.stopRouter?.();
  hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') } });
  hive.setApprovedMergeDeps({ scratchRoot: scratch, cleanup: () => false });
  const accepted = card.accepted ? { reviewPassed: { repo, worktree: wt, branch: BRANCH, target: TARGET, head, tokens: TOKENS } } : {};
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', project: 'PokeCamp', tokens: TOKENS, dependsOn: [],
    createdAt: '2026-12-24T10:00:00.000Z', steps: [{ title: 'work', kind: 'code' }], branch: BRANCH, ...accepted
  }]);

  const reviews = [];
  const reviewer = new MergeReviewer({
    repos: () => [repo], enabled: () => true, now: () => Date.parse('2026-12-24T10:00:00Z'),
    git: (cwd, args) => git(cwd, ...args),
    runReview: async (job) => { reviews.push(job); return { ok: true, stdout: 'REVIEW_BEGIN\nNo defects found.\n```json\n{"findings":[]}\n```\nREVIEW_END\n' }; },
    notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
    loadState: () => ({}), saveState: () => {}
  });
  const landed = [];
  const reviewRuns = [];
  hive.setMergeListener((m) => landed.push(m));
  hive.setMergeReviewListener?.((m) => { reviewRuns.push(reviewer.onMerged(m)); });

  const merge = { repo, branch: BRANCH, head, target: TARGET, testLine: '# pass 1', cardId: 'c', worktree: wt, before };
  const settled = () => Promise.all(reviewRuns);
  const card_ = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const kinds = () => { hive.flushWritesSync(); return logText(hive).split('\n').filter(Boolean).map((l) => JSON.parse(l).kind); };
  return { hive, repo, wt, head, before, merge, landed, reviews, settled, card: card_, kinds };
}

test('a merge that closes the card through the replayed review done notifies once and starts no model review', async (t) => {
  const f = await floor(t, { accepted: true });
  f.hive.replayedReviewDones.add('c');
  f.hive.recordAutoMergeSuccess('w1', 'god-1', f.merge);
  await f.settled();
  assert.equal(f.card().status, 'done');
  assert.ok(f.kinds().includes('review-held-done-closed'), 'closed by the replayed review done');
  assert.deepEqual(f.landed.map((m) => [m.repo, m.target, m.head]), [[f.repo, TARGET, f.head]]);
  assert.equal(f.reviews.length, 0, 'the accepted head is not reviewed again');
});

test('an ordinary merge notifies once and is reviewed once', async (t) => {
  const f = await floor(t);
  f.hive.recordAutoMergeSuccess('w1', 'god-1', f.merge);
  await f.settled();
  assert.equal(f.landed.length, 1);
  assert.equal(f.reviews.length, 1);
});

test('a merge on the Boss close path notifies once and starts no model review', async (t) => {
  const f = await floor(t);
  f.hive.recordAutoMergeSuccess('w1', 'god-1', f.merge, true);
  await f.settled();
  assert.equal(f.landed.length, 1);
  assert.equal(f.reviews.length, 0);
});

test('the later cleanup sweep does not notify or review again', async (t) => {
  const f = await floor(t);
  f.hive.recordAutoMergeSuccess('w1', 'god-1', f.merge);
  await f.settled();
  const closeout = { repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head: f.head };
  f.hive.patchTask('c', { status: 'done', passedReviewCloseout: closeout });
  f.hive.settlePassedReviewCloseouts();
  await f.settled();
  assert.ok(f.kinds().includes('passed-review-closeout'), 'the sweep ran');
  assert.equal(f.landed.length, 1);
  assert.equal(f.reviews.length, 1);
});

test('a head already handed to the listener is not handed over again', async (t) => {
  const f = await floor(t);
  f.hive.recordAutoMergeSuccess('w1', 'god-1', f.merge, true);
  f.hive.recordAutoMergeSuccess('w1', 'god-1', f.merge, true);
  assert.equal(f.landed.length, 1);
});

test('a passed-review merge and a Lime-approved merge notify even when the ledger refuses the close', async (t) => {
  const f = await floor(t, { accepted: true });
  f.hive.patchTask = () => false;
  f.hive.finishReviewPassed('c', f.card().reviewPassed, 'w1', { kind: 'merged', head: f.head, mode: 'fast-forward' });
  assert.ok(f.kinds().includes('review-passed-fallback') || f.card().status === 'blocked', 'the close was refused');
  assert.equal(f.landed.length, 1);
  const action = { type: 'merge', repo: f.repo, worktree: f.wt, branch: BRANCH, target: 'other-target', head: f.head };
  f.hive.settleApprovedMerge(f.card(), action, 'good', { kind: 'merged', head: f.head, before: f.before });
  assert.equal(f.card().status, 'blocked', 'the close was refused');
  assert.equal(f.landed.length, 2);
});

test('the merge tool\'s push request carries the merge to the listener, a plain push does not', async (t) => {
  const f = await floor(t);
  f.hive.bossPushHook = () => ({ ok: true, push: 'pushed' });
  f.hive.applyBossPushMessage('god-1', { repo: f.repo, branch: TARGET });
  assert.equal(f.landed.length, 0);
  f.hive.applyBossPushMessage('god-1', { repo: f.repo, branch: TARGET, merged: f.head });
  assert.deepEqual(f.landed.map((m) => [m.repo, m.target, m.head]), [[f.repo, TARGET, f.head]]);
  f.hive.applyBossPushMessage('w1', { repo: f.repo, branch: TARGET, merged: f.before });
  assert.equal(f.landed.length, 1, 'a worker cannot send it');
});

test('Camp wires the merge review to its own hook, so a landed merge alone never starts one', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainServices.ts'), 'utf8');
  assert.match(src, /hive\.setMergeReviewListener\(\(m\) => \{ void mergeReviewer\.onMerged\(m\); \}\)/);
  assert.match(src, /hive\.setMergeListener\(\(m\) => \{ void wwrReferenceRegen\.onMerged\(m\); \}\)/);
});
