'use strict';

// Card task-20261210070847-3625: a Boss close queues its Camp suite with the card id (and the retries of that suite keep it),
// so a depended-on card's close suite is promoted ahead of older queued jobs.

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

// The queued close outcome, driven through the real close path. The Camp suite itself cannot run in a
// fixture repo, so queueCampSuite hands the callback the suite verdict a passing run would; everything after it is real.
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
  const base = head(repo);
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  commit(wt, 'fix.txt', 'fix');
  const tip = head(wt);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD, title: 'Close', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', tokens: TOKENS, dependsOn: [],
    createdAt: '2026-12-05T10:00:00.000Z', brief: `Branch ${BRANCH} @ ${tip} (worktree ${wt}), base lime/local ${base}.`, notes: 'ready; awaiting boss merge'
  }]);
  const queued = [];
  hive.queueCampSuite = (plan, _isCurrent, onResult, _idle, meta) => { queued.push({ plan, onResult, meta }); };
  const outbox = path.join(home, 'hive', 'agents', 'god', 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.writeFileSync(path.join(outbox, 'edit-c1.json'), JSON.stringify({ to: 'harness', act: 'task-patch', receiptId: 'edit-c1', body: { id: CARD, status: 'done', tokens: TOKENS, result: 'ok' } }));
  hive.routeOnce();
  await hive.campSuiteQueue;
  const card = () => hive.tasks().tasks.find((x) => x.id === CARD);
  return { hive, home, repo, wt, base, tip, queued, card };
}



test('3625: a Boss close queues its suite with the card id and agent', async (t) => {
  const f = await closeFloor(t);
  assert.ok(f.queued.length >= 1, 'the close queued a suite');
  assert.equal(f.queued[0].meta?.cardId, CARD, JSON.stringify(f.queued[0].meta));
  assert.equal(f.queued[0].meta?.agentId, 'bulbasaur');
});

test('3625: a retry of a close suite keeps the card id', async (t) => {
  const f = await closeFloor(t);
  let retries = 0;
  for (let round = 0; round < 8 && f.queued.length > 0; round++) {
    const q = f.queued.shift();
    assert.equal(q.meta?.cardId, CARD, `round ${round} carried ${JSON.stringify(q.meta)}`);
    if (round > 0) retries++;
    commit(f.repo, `moved-${round}.txt`, 'target moved during the suite');
    q.onResult({ ...q.plan, result: { ok: true } });
    await f.hive.campSuiteQueue;
  }
  assert.ok(retries >= 1, 'the close retried at least once');
});
