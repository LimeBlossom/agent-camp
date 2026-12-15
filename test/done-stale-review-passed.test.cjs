'use strict';

// Card camp-done-after-sendback-gets-no-review-card: a done after a reviewer send-back logged done-to-reviewer but
// opened no review card, because the card kept reviewPassed from an older accept; the merge review ran instead. A done
// whose head carries commits reviewPassed does not cover opens a review card, and a send-back clears reviewPassed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const CARD = 'stale-review-passed';
const BRANCH = 'worker/stale-review-passed';
const WORKER = 'worker';
const REVIEWER = 'reviewer';
const SETTLE_MS = 1500;
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

/** A PokeCamp card whose reviewer accepted it once: reviewPassed names the first work commit. */
async function floor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-review-passed-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  stageCampSuite(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  fs.writeFileSync(path.join(wt, 'fix.txt'), 'fix\n');
  git(wt, 'add', 'fix.txt');
  git(wt, 'commit', '-qm', 'tests and fix');
  const passedHead = git(wt, 'rev-parse', 'HEAD');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: REVIEWER, name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: WORKER, name: 'Worker', provider: 'claude', cwd: home });
  // The hive's own auto-commit (a real `git add` in the hive root, 60 s timeout) is not under test and stalls under load.
  rmTree(path.join(home, 'hive', '.git'));
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD, title: 'Camp: accepted once', assignee: WORKER, status: 'doing', project: 'PokeCamp', tokens: TOKENS,
    dependsOn: [], createdAt: '2026-12-07T00:00:00.000Z', branch: BRANCH,
    testsReady: { branch: BRANCH, worktree: wt, head: passedHead, then: 'handoff', uncovered: [], declaredAt: '2026-12-07T00:01:00.000Z' },
    reviewPassed: { repo, worktree: wt, branch: BRANCH, target: 'lime/local', head: passedHead }
  }]);
  const agents = path.join(home, 'hive', 'agents');
  const send = async (agent, msg) => {
    fs.writeFileSync(path.join(agents, agent, 'outbox', Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg));
    await hive.routeSettled();
  };
  const settle = async (ms, until = () => false) => { const end = Date.now() + ms; while (Date.now() < end && !until()) { await hive.routeSettled(); await new Promise((r) => setTimeout(r, 20)); } };
  const commit = (name) => {
    fs.writeFileSync(path.join(wt, name), name + '\n');
    git(wt, 'add', name);
    git(wt, 'commit', '-qm', 'more work ' + name);
    return git(wt, 'rev-parse', 'HEAD');
  };
  const done = (tip) => ({ to: 'god', act: 'done', subject: CARD + ' done', cardId: CARD, body: 'Fix on ' + BRANCH + ' @ ' + tip + ' (worktree ' + wt + ').\n# tests 3\n# pass 3\n# fail 0', tokens: TOKENS });
  // The reviewer's send_back verdict and a Boss rework both land in applyRework; a mail is the Boss's form of it.
  const sendBack = () => send('god', { to: WORKER, act: 'request', subject: 'fix three things', body: 'details', rework: CARD, escalate: false });
  const card = () => hive.readLedger().find((c) => c.id === CARD);
  const opened = () => hive.logTail(300).filter((r) => r.kind === 'review-open' && r.id === CARD);
  const trail = () => JSON.stringify(hive.logTail(30).map((r) => [r.kind, r.reason ?? r.subject ?? r.note ?? '']));
  return { repo, wt, passedHead, hive, send, settle, commit, done, sendBack, card, opened, trail };
}

test('a send-back clears a reviewPassed left from an earlier accept', async (t) => {
  const f = await floor(t);
  assert.equal(f.card().reviewPassed?.head, f.passedHead);
  await f.sendBack();
  assert.equal(f.card().reviewPassed, undefined, f.trail());
});

test('a done with commits past a stale reviewPassed opens a review card at the new head', async (t) => {
  const f = await floor(t);
  const tip = f.commit('more.txt');
  await f.send(WORKER, f.done(tip));
  await f.settle(SETTLE_MS, () => f.opened().length > 0);
  const opened = f.opened();
  assert.equal(opened.length, 1, f.trail());
  const rc = f.hive.readLedger().find((c) => c.id === opened[0].reviewCard);
  assert.equal(rc?.assignee, REVIEWER);
  assert.equal(rc?.reviewOf?.head, tip);
  assert.equal(git(f.repo, 'rev-parse', 'lime/local') === tip, false, 'nothing merges before the review');
});

test('after a send-back, a done with a new commit opens a review card (the reported case)', async (t) => {
  const f = await floor(t);
  await f.sendBack();
  f.hive.writeTasks(f.hive.readLedger().map((c) => (c.id === CARD ? { ...c, status: 'doing' } : c)));
  const tip = f.commit('after-sendback.txt');
  await f.send(WORKER, f.done(tip));
  await f.settle(SETTLE_MS, () => f.opened().length > 0);
  const opened = f.opened();
  assert.equal(opened.length, 1, f.trail());
  assert.equal(f.hive.readLedger().find((c) => c.id === opened[0].reviewCard)?.reviewOf?.head, tip);
});

test('a done at the reviewPassed head opens no second review card', async (t) => {
  const f = await floor(t);
  await f.send(WORKER, f.done(f.passedHead));
  await f.settle(SETTLE_MS);
  assert.deepEqual(f.opened(), [], f.trail());
});

test('a base-only rebase (same patches, new head) opens no new review card', async (t) => {
  const f = await floor(t);
  fs.writeFileSync(path.join(f.repo, 'moved.txt'), 'moved\n');
  git(f.repo, 'add', 'moved.txt');
  git(f.repo, 'commit', '-qm', 'base moves');
  git(f.wt, 'rebase', 'lime/local');
  const tip = git(f.wt, 'rev-parse', 'HEAD');
  assert.notEqual(tip, f.passedHead);
  await f.send(WORKER, f.done(tip));
  await f.settle(SETTLE_MS, () => f.opened().length > 0);
  assert.deepEqual(f.opened(), [], f.trail());
});

test('a removed reviewed worktree does not hide a stale pass: new commits open a review card', async (t) => {
  const f = await floor(t);
  const tip = f.commit('late.txt');
  const card = f.card();
  f.hive.writeTasks(f.hive.readLedger().map((c) => (c.id === CARD ? { ...c, reviewPassed: { ...card.reviewPassed, worktree: path.join(path.dirname(f.wt), 'wt-gone') } } : c)));
  await f.send(WORKER, f.done(tip));
  await f.settle(SETTLE_MS, () => f.opened().length > 0);
  assert.equal(f.opened().length, 1, f.trail());
});
