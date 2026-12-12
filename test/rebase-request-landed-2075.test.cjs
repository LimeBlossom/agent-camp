'use strict';

// Card task-20261206102258-2075: the harness asks a worker to rebase only when the branch has work the target lacks.
// A done card, or a branch whose every commit is already on the target by patch id (a cherry-pick), gets no rebase request.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/fix';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}
function commit(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git(dir, 'add', rel);
  git(dir, 'commit', '-qm', rel);
}

/** A Camp main tree on lime/local and a worker worktree on BRANCH with one commit; the target then moves on,
 *  so the branch no longer fast-forwards. `landed` also cherry-picks the worker commit onto the target first. */
async function floor(t, { landed = false, conflict = false, status = 'blocked' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rebase-landed-2075-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  const wt = path.join(root, 'worker-wt');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', TARGET);
  commit(repo, 'base.txt', 'base\n');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'fix.txt', 'fix\n');
  const tip = git(wt, 'rev-parse', 'HEAD');
  if (landed) git(repo, 'cherry-pick', tip);
  if (!conflict) commit(repo, 'other.txt', 'target moved\n');
  if (conflict) commit(repo, 'fix.txt', 'conflicting work\n');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status, project: 'PokeCamp', branch: BRANCH, steps: [{ title: 'work', kind: 'code' }], tokens: TOKENS, dependsOn: [],
    createdAt: '2026-12-06T00:00:00Z', brief: `Branch ${BRANCH} in ${wt}`, notes: 'worker done; awaiting boss merge'
  }]);
  const outbox = path.join(home, 'hive', 'agents', 'god', 'outbox');
  // The Boss closes the card: a task-patch to harness with status done runs the close-time merge gates.
  let n = 0;
  const close = async () => {
    const rid = `close-${n++}`;
    fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
    fs.writeFileSync(path.join(outbox, `${rid}.json`), JSON.stringify({ to: 'harness', act: 'task-patch', receiptId: rid, body: { id: 'c', status: 'done', tokens: TOKENS } }));
    hive.routeOnce();
    await hive.campSuiteQueue;
  };
  const done = (subject, body) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', `done-${Date.now()}.json`),
      JSON.stringify({ to: 'boss', act: 'done', subject, body }));
    hive.routeOnce();
  };
  const rebaseRequests = () => hive.inbox('w1').filter((m) => m.act === 'request' && /rebase|rebuild/i.test(m.subject + ' ' + m.body));
  return { hive, home, done, close, rebaseRequests };
}

test('closing a card whose branch was cherry-picked onto the target sends no rebase request', async (t) => {
  const f = await floor(t, { landed: true });
  f.done('c: done', `${BRANCH} is done. Tests: 1/1 pass`);
  await f.close();
  assert.equal(f.rebaseRequests().length, 0, JSON.stringify(f.hive.inbox('w1')));
});

test('closing a card whose branch is behind the target holds it for the Boss and mails the worker no rebase request (card 1962)', async (t) => {
  const f = await floor(t, { conflict: true });
  f.done('c: done', `${BRANCH} is done. Tests: 1/1 pass`);
  await f.close();
  assert.equal(f.rebaseRequests().length, 0, JSON.stringify(f.hive.inbox('w1')));
});

test('a done card whose branch diverged gets no rebase request when the close re-runs the gates', async (t) => {
  const f = await floor(t, { conflict: true, status: 'done' });
  f.done('c: done', `${BRANCH} is done. Tests: 1/1 pass`);
  await f.close();
  assert.equal(f.rebaseRequests().length, 0, JSON.stringify(f.hive.inbox('w1')));
});

test('a worker done on a done card whose branch was cherry-picked gets no rebase request', async (t) => {
  const f = await floor(t, { landed: true, status: 'done' });
  f.done('c: done', `${BRANCH} is done. Tests: 1/1 pass`);
  assert.equal(f.rebaseRequests().length, 0, JSON.stringify(f.hive.inbox('w1')));
});

