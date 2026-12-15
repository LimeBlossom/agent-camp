'use strict';

// A card whose done is in and waits only on Lime's approval (auto-merge held: approval pending) is not
// in the worker's open cards, so the harness neither restarts nor nudges the worker on it (card camp-done-waiting-on-lime-still-doing).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { openCards } = loadTs('src/shared/openCards.ts');
const { todoNudgeText } = loadTs('src/main/todoNudge.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

async function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-wait-lime-'));
  t.after(() => rmTree(tmp));
  const mainRepo = path.join(tmp, 'main-repo');
  const wt = path.join(tmp, 'worktree');
  git('init', '-q', '-b', 'master', mainRepo);
  fs.writeFileSync(path.join(mainRepo, 'base.txt'), 'base');
  git('-C', mainRepo, 'add', 'base.txt');
  git('-C', mainRepo, 'commit', '-qm', 'base');
  git('-C', mainRepo, 'worktree', 'add', '-q', '-b', 'worker/feature-1', wt, 'master');
  fs.writeFileSync(path.join(wt, 'feature.txt'), 'work');
  git('-C', wt, 'add', 'feature.txt');
  git('-C', wt, 'commit', '-qm', 'feature');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-wait-lime-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'rev', name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.setFfMergeDeps({ repos: { GT: mainRepo, HoHo: mainRepo, Camp: mainRepo } });
  hive.writeTasks([{ id: 'camp-1', title: 'T', assignee: 'w1', status: 'doing', project: 'WWR', brief: 'b', approvalRequired: true, tests: false, branch: 'worker/feature-1', reviewPassed: { repo: mainRepo, worktree: wt, branch: 'worker/feature-1', target: 'master', head: git('-C', wt, 'rev-parse', 'HEAD') }, tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'no change' } }]);
  const post = (name, msg) => fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', name), JSON.stringify(msg));
  return { hive, post, wt, home };
}

test('a done held for approval takes its card out of the worker open cards', async (t) => {
  const { hive, post, wt, home } = await setup(t);
  post('w-done.json', { to: 'boss', act: 'done', subject: 'camp-1 done', cardId: 'camp-1', body: `Branch worker/feature-1, head ${git('-C', wt, 'rev-parse', '--short', 'HEAD')} (worktree ${wt}).\nSpiderTests verbatim: Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31` });
  await hive.routeSettled();
  await hive.campSuiteQueue;
  await hive.routeSettled();
  await hive.flushWrites();
  const tasks = hive.tasks().tasks;
  const card = tasks.find((c) => c.id === 'camp-1');
  assert.notEqual(card.status, 'done', 'the card waits for Lime; it is not done');
  assert.equal(card.status, 'todo', 'a handed-off done leaves doing (card 3390)');
  assert.deepEqual(openCards('w1', tasks).map((c) => c.id), [], 'a card waiting on Lime is not the worker\'s open card');
});

test('the nudge never tells a worker to set status blocked, which a worker patch refuses', () => {
  const text = todoNudgeText([{ id: 'a', status: 'doing', title: 't' }], '/tmp/outbox');
  assert.doesNotMatch(text, /(?<!not )set (the )?status (to )?"?blocked/i);
});
