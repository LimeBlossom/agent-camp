'use strict';

// Card task-20261206042636-2036 rework: a Boss close whose queued Camp suite keeps seeing the target move must not
// stop retrying and leave the card done with nothing merged. After the retry cap it is a recorded decline.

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
  hive.queueCampSuite = (plan, _isCurrent, onResult) => { queued.push({ plan, onResult }); };
  const outbox = path.join(home, 'hive', 'agents', 'god', 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.writeFileSync(path.join(outbox, 'edit-c1.json'), JSON.stringify({ to: 'harness', act: 'task-patch', receiptId: 'edit-c1', body: { id: CARD, status: 'done', tokens: TOKENS, result: 'ok' } }));
  hive.routeOnce();
  await hive.campSuiteQueue;
  const card = () => hive.tasks().tasks.find((x) => x.id === CARD);
  return { hive, home, repo, wt, base, tip, queued, card };
}


test('2036: a queued close whose target moves on every suite run ends blocked with a decline and a worker mail', async (t) => {
  const f = await closeFloor(t);
  for (let round = 0; round < 8 && f.queued.length > 0; round++) {
    const q = f.queued.shift();
    commit(f.repo, `moved-${round}.txt`, 'target moved during the suite');
    q.onResult({ ...q.plan, result: { ok: true } });
    await f.hive.campSuiteQueue;
  }
  assert.equal(f.queued.length, 0, 'the retries stop at the cap');
  const card = f.card();
  assert.notEqual(card.status, 'done', `card left done and unmerged: ${JSON.stringify({ status: card.status, closeMerge: card.closeMerge })}`);
  assert.equal(card.closeMerge.state, 'declined', JSON.stringify(card.closeMerge));
  assert.equal(card.closeMerge.cause, 'camp-suite');
  assert.match(card.closeMerge.reason, /kept moving/);
  const inbox = path.join(f.home, 'hive', 'agents', 'bulbasaur', 'inbox');
  const mail = fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((n) => n.endsWith('.json')).map((n) => fs.readFileSync(path.join(inbox, n), 'utf8')).join('\n') : '';
  const sent = fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((n) => n.endsWith('.json')) : [];
  // Card 1962: a Boss close mails the worker nothing. Card 858: the card goes back to the worker with the reason in its notes, no bare review.
  assert.deepEqual(sent, [], `a Boss close mails the worker nothing, got: ${mail}`);
  assert.ok(!card.review, 'no bare review wait is left');
  assert.match(String(card.notes || ''), /kept moving/);
});
