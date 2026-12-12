'use strict';

// A worker whose only doing card is a done held for review is free for the next pool card; a live doing card still holds it.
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
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');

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
  // Pumps the router until `until()` holds or `ms` passes; with no `until` it runs the whole window.
  const settle = async (ms, until = () => false) => { const end = Date.now() + ms; while (Date.now() < end && !until()) { await hive.routeSettled(); await new Promise((r) => setTimeout(r, 20)); } };
  const workerMail = () => hive.inbox(WORKER).length;
  return { repo, base, tip, hive, send, card, done, reviewPassed, settle, workerMail };
}


const NEXT = { id: 'next', title: 'Next', status: 'todo', assignment: 'pool', project: 'PokeCamp', kind: 'code', dependsOn: [], createdAt: '2026-12-07T00:30:00.000Z' };
const claim = (cards) => planPoolClaim(cards, {
  workers: [{ id: WORKER, dormant: false, live: true, idle: true, restorable: true, kinds: ['code'], projects: ['PokeCamp'] }]
});

test('a worker with a live doing card is not eligible for the next pool card', () => {
  const live = { id: CARD, title: 'live', status: 'doing', assignee: WORKER, project: 'PokeCamp', kind: 'code', dependsOn: [], createdAt: '2026-12-07T00:00:00.000Z' };
  assert.equal(claim([live, NEXT]), null);
});

test('a worker whose only doing card is a done held awaiting Boss review is eligible for the next pool card', async (t) => {
  const f = await floor(t);
  await f.send(WORKER, f.done);
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), f.base, 'the done is held awaiting Boss review');
  const plan = claim([...f.hive.tasks().tasks, NEXT]);
  assert.equal(plan && plan.assignee, WORKER);
});

test('a pool card claimed by a live worker whose other doing card awaits Lime\'s approval is not released again', async (t) => {
  const f = await floor(t);
  f.hive.setLiveAgentSource(() => [WORKER]);
  const asking = { ...f.card(), assignment: 'pool', approveAction: { kind: 'merge', askedAt: '2026-12-07T00:20:00.000Z' } };
  const claimed = { ...NEXT, assignee: WORKER, claimId: 'c1', claimedAt: '2026-12-07T00:31:00.000Z' };
  assert.equal(claim([asking, NEXT])?.assignee, WORKER, 'the planner counts the worker free');
  f.hive.writeTasks([asking, claimed]);
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), []);
  assert.equal(f.hive.tasks().tasks.find((c) => c.id === NEXT.id).assignee, WORKER);
});
