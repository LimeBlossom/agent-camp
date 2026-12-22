'use strict';

// Card 2182: a done held at "tests-first handoff ... awaits Boss review" is merged by the harness the moment the
// Boss's reviewPassed names the branch tip; the worker resends nothing. A reviewPassed at another head merges nothing.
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

const CARD = 'review-held-done';
const BRANCH = 'worker/review-held-done';
const WORKER = 'worker';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

/** Tests and fix in one commit: the branch tip IS the testsReady head. */
async function floor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-held-done-'));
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
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  fs.writeFileSync(path.join(wt, 'fix.txt'), 'fix\n');
  git(wt, 'add', 'fix.txt');
  git(wt, 'commit', '-qm', 'tests and fix');
  const tip = git(wt, 'rev-parse', 'HEAD');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WORKER, name: 'Worker', provider: 'claude', cwd: home });
  // The hive's own auto-commit (a real `git add` in the hive root, 60 s timeout) is not under test and stalls under load.
  rmTree(path.join(home, 'hive', '.git'));
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD, title: 'Camp: review held done', assignee: WORKER, status: 'doing', project: 'PokeCamp', tokens: TOKENS,
    dependsOn: [], createdAt: '2026-12-07T00:00:00.000Z',
    testsReady: { branch: BRANCH, worktree: wt, head: tip, then: 'handoff', uncovered: [], declaredAt: '2026-12-07T00:01:00.000Z' }
  }]);
  const root2 = path.join(home, 'hive');
  const send = async (agent, msg) => {
    fs.writeFileSync(path.join(root2, 'agents', agent, 'outbox', Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg));
    await hive.routeSettled();
  };
  const card = () => hive.tasks().tasks.find((c) => c.id === CARD);
  const done = { to: 'god', act: 'done', subject: CARD + ' done', body: 'Fix on ' + BRANCH + ' @ ' + tip + ' (worktree ' + wt + ').\n# tests 3\n# pass 3\n# fail 0', tokens: TOKENS };
  const reviewPassed = (head) => ({ to: 'harness', act: 'task-patch', body: { id: CARD, reviewPassed: { repo, worktree: wt, branch: BRANCH, target: 'lime/local', head } } });
  // The replay routes from a 0 ms timer that routeSettled does not await: yield one timer turn, route to the end, repeat
  // until the state holds. No deadline; a hang ends at the test runner's own timeout.
  const settleUntil = async (until) => { while (!until()) { await new Promise((r) => setTimeout(r, 0)); await hive.routeSettled(); } };
  const stillHeld = () => hive.reviewHeldDones.has(CARD);
  const workerMail = () => hive.inbox(WORKER).length;
  return { repo, base, tip, hive, send, card, done, reviewPassed, settleUntil, stillHeld, workerMail };
}

test('a held done merges and closes when the Boss reviewPassed names its head, with no worker resend', async (t) => {
  const f = await floor(t);
  await f.send(WORKER, f.done);
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), f.base, 'the done is held awaiting Boss review');
  const mailBefore = f.workerMail();
  await f.send('god', f.reviewPassed(f.tip));
  await f.settleUntil(() => f.card().status === 'done');
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), f.tip, 'merged without a resent done');
  assert.equal(f.card().status, 'done');
  assert.equal(f.workerMail(), mailBefore, 'the worker is not mailed or woken');
});

test('a reviewPassed at an older head merges nothing', async (t) => {
  const f = await floor(t);
  await f.send(WORKER, f.done);
  await f.send('god', f.reviewPassed(f.base));
  assert.ok(f.stillHeld(), 'the reviewPassed at another head leaves the done held, so no replay was scheduled');
  await f.hive.routeSettled();
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), f.base);
  assert.notEqual(f.card().status, 'done');
});
