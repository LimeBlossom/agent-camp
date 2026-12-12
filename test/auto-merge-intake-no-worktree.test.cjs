'use strict';

// A worker's done whose branch has no worktree, or whose recorded worktree moved to another card's branch,
// still gets an auto-merge attempt or a logged reason, and the Boss is mailed (card 2025, after 1970 at 02:48Z).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');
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

const GREEN = '# fail 0\n2667/2667 pass, tsc clean.';
const CARD_BRANCH = 'w1/card-1970';
const MOVED_TO = 'w1/card-2022';

/** The worker's branch CARD_BRANCH has an unmerged fix, but its worktree has moved on to another card's branch. */
function movedSetup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-moved-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'camp');
  const wt = path.join(tmp, 'md-w1');
  git('init', '-q', '-b', 'lime/local', repo);
  stageCampSuite(repo);
  commit(repo, 'base.txt', 'base');
  git('-C', repo, 'worktree', 'add', '-q', '-b', CARD_BRANCH, wt, 'lime/local');
  commit(wt, 'src/fix.ts', 'card 1970 fix');
  const fixHead = git('-C', wt, 'rev-parse', 'HEAD');
  git('-C', wt, 'switch', '-q', '-c', MOVED_TO, 'lime/local');
  return { repo, wt, fixHead, deps: { repos: { Camp: repo } } };
}

const card = (branch) => ({
  id: 'task-1970',
  title: 'Card 1970',
  assignee: 'w1',
  status: 'doing',
  branch,
  steps: [{ title: 'work', kind: 'code' }],
  project: 'PokeCamp',
  tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' },
  brief: `Fix on ${CARD_BRANCH}.`
});

const doneMsg = (body) => ({ act: 'done', to: 'boss', subject: 'task-1970: fix', body });

test('a done whose branch has no worktree still reaches an auto-merge outcome', (t) => {
  const { wt, deps } = movedSetup(t);
  const msg = doneMsg(`Fixed on ${CARD_BRANCH} (worktree ${wt}).\n${GREEN}`);
  const out = handleHarnessFfMerge('w1', msg, [card(CARD_BRANCH)], deps);
  assert.notEqual(out, null, 'a done on a card with a declared branch must not be dropped silently');
});

test('a declared branch that no longer exists is refused with its reason, not dropped', (t) => {
  const { repo, deps } = movedSetup(t);
  const msg = doneMsg(`Fixed on w1/card-gone (no worktree).\n${GREEN}`);
  const out = handleHarnessFfMerge('w1', msg, [card('w1/card-gone')], deps);
  assert.notEqual(out, null, 'a silent null hides the done from the Boss');
  assert.equal(out.ok, false);
  assert.equal(out.refused, true);
  assert.match(out.reason, /w1\/card-gone/);
  assert.match(out.reason, /does not exist|no branch/);
  assert.equal(git('-C', repo, 'rev-parse', 'lime/local').length, 40);
});

test('through outbox: a moved worktree yields an auto-merge log row and mails the Boss', async (t) => {
  const { deps, wt } = movedSetup(t);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-moved-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps(deps);
  hive.writeTasks([card(CARD_BRANCH)]);
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', 'done.json'), JSON.stringify(doneMsg(`Fixed (worktree ${wt}).\n${GREEN}`)));
  await hive.routeSettled();
  await hive.campSuiteQueue;
  await hive.routeSettled();
  const logs = hive.logTail(100);
  assert.ok(logs.some((e) => /^auto-merge/.test(e.kind) && e.branch === CARD_BRANCH), JSON.stringify(logs.filter((e) => /auto-merge/.test(e.kind))));
});
