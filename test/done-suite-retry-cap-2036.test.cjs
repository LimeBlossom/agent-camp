'use strict';

// Card task-20261206053046-2045 (review of 2130e0e7a, card 2036): the done-file path of the Camp suite retry cap.
// A worker's done whose queued Camp suite keeps seeing the target move gets a decline mail after the cap, and the
// retry bookkeeping is cleared. The Boss-close path is covered by close-suite-retry-cap-2036.test.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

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

const GREEN = 'Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';
const CARD = 'camp-fix';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'fixture' };

async function doneFloor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'done-retry-cap-2036-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  const wt = path.join(root, 'worker-wt');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git('-C', repo, 'init', '-q', '-b', 'lime/local');
  commit(repo, 'base.txt', 'base');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'charmander/camp-fix', wt, 'lime/local');
  commit(wt, 'src/fix.txt', 'fix');
  const tip = head(wt);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'charmander-abc', name: 'Charmander', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD, title: 'Camp: fix', assignee: 'charmander-abc', status: 'blocked', project: 'PokeCamp', tokens: TOKENS, dependsOn: [],
    createdAt: '2026-12-05T10:00:00.000Z', kind: 'code', brief: 'b', branch: 'charmander/camp-fix',
    steps: [{ title: 'work', kind: 'code' }], notes: 'ready; awaiting boss merge'
  }]);
  const queued = [];
  hive.queueCampSuite = (plan, _isCurrent, onResult) => { queued.push({ plan, onResult }); };
  const outbox = path.join(home, 'hive', 'agents', 'charmander-abc', 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(outbox, 'done.json'), JSON.stringify({
    act: 'done', to: 'boss', subject: 'camp-fix done', body: `Branch charmander/camp-fix (worktree ${wt}).\n${GREEN}`
  }));
  await hive.routeSettled();
  await hive.campSuiteQueue;
  return { hive, home, repo, wt, tip, queued };
}

test('2036: a done whose Camp suite keeps seeing the target move declines after the cap, with the decline on the card and cleared bookkeeping', async (t) => {
  const f = await doneFloor(t);
  let rounds = 0;
  for (let round = 0; round < 10 && f.queued.length > 0; round++) {
    const q = f.queued.shift();
    rounds++;
    commit(f.repo, `moved-${round}.txt`, 'target moved during the suite');
    q.onResult({ ...q.plan, result: { ok: true, line: GREEN } });
    await f.hive.campSuiteQueue;
    await f.hive.routeSettled();
  }
  assert.equal(f.queued.length, 0, 'the retries stop');
  assert.equal(rounds, 4, 'one suite run, then three retries, then the decline on the fourth result');
  assert.equal(head(f.repo) === f.tip, false, 'nothing merged');
  // Card 2478: the decline goes back on the card, not into the worker's session.
  assert.equal(f.hive.inbox('charmander-abc').length, 0, 'the worker is not mailed');
  // Card 3523: the done released the card, so the decline sends it back to the pool with its author preferred.
  const declined = f.hive.tasks().tasks.find((c) => (c.assignee || c.preferredAssignee) === 'charmander-abc');
  assert.equal(declined.status, 'todo', 'the card goes back for its worker');
  assert.match(String(declined.notes), /kept moving/, 'the card carries the decline');
  const boss = f.hive.inbox('god').map((m) => m.body ?? '').join('\n');
  assert.match(boss, /Auto-merge declined: The target or worker commit kept moving/, 'the Boss message carries the decline note');
  assert.equal(f.hive.campSuiteRetries.size, 0, 'retry bookkeeping cleared');
  assert.equal(f.hive.campSuiteOutbox.size, 0, 'suite outbox cleared');
});
