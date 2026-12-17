'use strict';

// Card close-merge-already-landed, send-back 1: a queued Boss close (Camp suite first) keeps the merge its close patch
// attests. The suite retry must hand closeAttestedMerges to the close merge, or it re-merges work already on the target.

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
const commit = (dir, rel, text, subject = rel) => {
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', subject);
  return git('-C', dir, 'rev-parse', 'HEAD');
};
const head = (dir) => git('-C', dir, 'rev-parse', 'HEAD');

const { HiveManager } = loadTs('src/main/hive.ts');
const CARD = 'queued-attested';
const BRANCH = `bulbasaur/${CARD}`;
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

test('a queued Camp close keeps its attested merge through the suite retry and does not re-merge', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'close-queued-attested-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  const wt = path.join(root, 'worker-wt');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git('-C', repo, 'init', '-q', '-b', 'lime/local');
  commit(repo, 'base.txt', 'base');
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  commit(wt, 'fix.txt', 'fix', 'fix: the work');
  // The work lands through another branch as a conflict-fixed rebase (same subject, other patch), not yet on the target.
  git('-C', repo, 'branch', 'stacked', 'lime/local');
  const stackedWt = path.join(root, 'stacked-wt');
  git('-C', repo, 'worktree', 'add', '-q', stackedWt, 'stacked');
  commit(stackedWt, 'fix.txt', 'fix, conflict-fixed', 'fix: the work');
  const landed = commit(stackedWt, 'later.txt', 'later');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD, title: 'Close', assignee: 'bulbasaur', status: 'blocked', branch: BRANCH, project: 'PokeCamp', tokens: TOKENS, dependsOn: [],
    createdAt: '2026-12-05T10:00:00.000Z', brief: `Branch ${BRANCH} @ ${head(wt)} (worktree ${wt}), base lime/local ${head(repo)}.`, notes: 'ready; awaiting boss merge'
  }]);
  const queued = [];
  hive.queueCampSuite = (plan, _isCurrent, onResult) => { queued.push({ plan, onResult }); };
  const outbox = path.join(home, 'hive', 'agents', 'god', 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.writeFileSync(path.join(outbox, 'edit-c1.json'), JSON.stringify({ to: 'harness', act: 'task-patch', receiptId: 'edit-c1', body: {
    id: CARD, status: 'done', tokens: TOKENS, result: 'ok', mergesAppend: { sha: landed.slice(0, 9), repo, target: 'lime/local' }
  } }));
  hive.routeOnce();
  await hive.campSuiteQueue;
  assert.equal(queued.length, 1, 'the close queued one suite run');

  // While the suite runs, the attested merge reaches the target.
  git('-C', repo, 'merge', '-q', '--ff-only', 'stacked');
  // Every suite run passes; a moved target may ask for another run on its new head.
  for (let i = 0; i < 3 && queued.length; i++) {
    const q = queued.shift();
    q.onResult({ ...q.plan, result: { ok: true } });
    await hive.campSuiteQueue;
  }

  const card = hive.tasks().tasks.find((x) => x.id === CARD);
  assert.equal(head(repo), landed, 'nothing re-merged onto the target');
  assert.equal(card.status, 'done', JSON.stringify({ status: card.status, closeMerge: card.closeMerge, notes: card.notes }));
  assert.equal(card.closeMerge && card.closeMerge.state, 'merged', JSON.stringify(card.closeMerge));
  assert.equal(card.closeMerge.sha, landed, 'the outcome names the attested merge');
});
