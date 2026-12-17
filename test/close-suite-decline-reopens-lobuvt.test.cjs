'use strict';

// Card task-20261209135616-lobuvt: a queued Boss close whose Camp suite run comes back red declines the merge. The card
// reopens to its open status (not done), and the decline is recorded as the typed closeMerge field with a card note.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};
const head = (dir) => git('-C', dir, 'rev-parse', 'HEAD');

// Card lobuvt: the queued close outcome, driven through the real close path. The fixture below is adapted from card 1981's
// tests in close-idle-rebase-1889.test.cjs (hence the close1981 ids). The Camp suite itself cannot run in a
// fixture repo, so queueCampSuite captures the callback; the test hands it a failing verdict (see below), and everything after it is real.
const { HiveManager } = loadTs('src/main/hive.ts');
const CARD = 'close1981';
const BRANCH = `bulbasaur/${CARD}`;
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

async function closeFloor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'close-merge-1981-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  const wt = path.join(root, 'worker-wt');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git('-C', repo, 'init', '-q', '-b', 'lime/local');
  commit(repo, 'base.txt', 'base');
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  commit(wt, 'fix.txt', 'fix');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD, title: 'Close', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', tokens: TOKENS, dependsOn: [],
    createdAt: '2026-12-05T10:00:00.000Z', brief: `Branch ${BRANCH} @ ${head(wt)} (worktree ${wt}), base lime/local ${head(repo)}.`, notes: 'ready; awaiting boss merge'
  }]);
  const queued = [];
  hive.queueCampSuite = (plan, _isCurrent, onResult) => { queued.push({ plan, onResult }); };
  const outbox = path.join(home, 'hive', 'agents', 'god', 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.writeFileSync(path.join(outbox, 'edit-c1.json'), JSON.stringify({ to: 'harness', act: 'task-patch', receiptId: 'edit-c1', body: { id: CARD, status: 'done', tokens: TOKENS, result: 'ok' } }));
  hive.routeOnce();
  await hive.campSuiteQueue;
  const card = () => hive.tasks().tasks.find((x) => x.id === CARD);
  return { hive, repo, queued, card };
}


test('lobuvt: a queued close whose suite run fails reopens the card with closeMerge declined', async (t) => {
  const f = await closeFloor(t);
  assert.equal(f.queued.length, 1, 'the close queued one suite run');
  const q = f.queued.shift();
  const targetBefore = head(f.repo);
  q.onResult({ ...q.plan, result: { ok: false, reason: '1 test failed', failing: ['test/x.test.cjs'] } });
  await f.hive.campSuiteQueue;
  const card = f.card();
  assert.equal(card.status, 'todo', `reopened to an open status, not done: ${JSON.stringify({ status: card.status, closeMerge: card.closeMerge })}`);
  assert.equal(card.closeMerge.state, 'declined', JSON.stringify(card.closeMerge));
  assert.equal(card.closeMerge.cause, 'camp-suite');
  assert.match(card.closeMerge.reason, /fail/i);
  assert.ok(!card.review, 'card 858: no bare Boss-review wait; the card goes back to its worker');
  assert.match(card.notes, /review wait \(close-declined(-late)?\) back to you/);
  assert.match(String(card.notes), /queued close merge refused, card left open/);
  assert.equal(head(f.repo), targetBefore, 'nothing merged onto the target');
  assert.equal(f.queued.length, 0, 'a red suite is not retried');
});
