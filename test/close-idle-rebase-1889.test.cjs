'use strict';

require('../test-support/fixture-identity.cjs');

// Card task-20261205132653-1889: (1) an idle worker's clean branch is rebased before a close decline reopens the card;
// (2) a queued close outcome lands on the card as one typed field the Boss reads once.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { hiveSource } = require('../test-support/main-source.cjs');

const { rebaseIdleWorkerBranch, closeMergeOutcome } = loadTs('src/main/harnessFfMerge.ts');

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

function staleRepo(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-idle-rebase-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'camp');
  const wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', 'lime/local', repo);
  commit(repo, 'base.txt', 'base');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'w1/fix', wt, 'lime/local');
  commit(wt, 'worker.txt', 'worker change');
  const candidate = head(wt);
  commit(repo, 'main-advance.txt', 'target moved');
  return { repo, wt, candidate, target: head(repo) };
}

test('an idle worker with a clean branch is rebased onto the target, so the close can retry', (t) => {
  const { repo, wt, target, candidate } = staleRepo(t);
  const out = rebaseIdleWorkerBranch(repo, 'lime/local', 'w1/fix');
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.notEqual(head(wt), candidate, 'the worker HEAD moved onto the target');
  assert.equal(spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', target, head(wt)]).status, 0);
});

test('a dirty worker worktree is not rebased and its HEAD does not move', (t) => {
  const { repo, wt, candidate } = staleRepo(t);
  fs.writeFileSync(path.join(wt, 'uncommitted.txt'), 'x');
  const out = rebaseIdleWorkerBranch(repo, 'lime/local', 'w1/fix');
  assert.equal(out.ok, false);
  assert.match(out.reason, /clean|verified|checked out/);
  assert.equal(head(wt), candidate);
});

test('a branch with no linked worker worktree is not rebased', (t) => {
  const { repo } = staleRepo(t);
  git('-C', repo, 'branch', 'loose/one', 'lime/local');
  const out = rebaseIdleWorkerBranch(repo, 'lime/local', 'loose/one');
  assert.equal(out.ok, false);
});

test('a merged queued outcome is typed: the merged sha and when', () => {
  const at = '2026-12-05T14:00:00.000Z';
  assert.deepEqual(closeMergeOutcome({ at, merged: { sha: 'abc123' } }),
    { state: 'merged', sha: 'abc123', at });
});

test('a declined queued outcome carries the cause and the reason, and a refusal the same', () => {
  const at = '2026-12-05T14:00:00.000Z';
  const declined = closeMergeOutcome({ at, declined: { cause: 'camp-suite', reason: '1 test failed' } });
  assert.deepEqual(declined, { state: 'declined', cause: 'camp-suite', reason: '1 test failed', at });
  assert.equal(closeMergeOutcome({ at, refused: 'card left open' }).state, 'refused');
});

test('hive.ts tries the idle rebase on a diverged close decline and writes the queued outcome to the card', () => {
  const source = hiveSource();
  assert.match(source, /result\.cause === 'diverged'[\s\S]{0,400}rebaseIdleWorkerBranch\(/, 'the diverged decline rebases an idle worker first');
  assert.match(source, /const closeMerge = lateDecline \? closeMergeOutcome\(/, 'the queued outcome is built as a typed value');
  assert.match(source, /patchTask\(cardId, \{ closeMerge \}/, 'and written to the card as one field');
});

// Card 1981: the queued close outcome, driven through the real close path. The Camp suite itself cannot run in a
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
  return { hive, repo, wt, base, tip, queued, card };
}

test('card 1981: a queued close whose merge landed records merged with the landed sha', async (t) => {
  const f = await closeFloor(t);
  assert.equal(f.queued.length, 1, 'the close queued its merge behind the suite');
  f.queued[0].onResult({ ...f.queued[0].plan, result: { ok: true } });
  assert.equal(head(f.repo), f.tip, 'the branch landed on the target');
  assert.equal(f.card().closeMerge.state, 'merged');
  assert.equal(f.card().closeMerge.sha, f.tip);
});

test('card 1981: a queued close whose branch was already merged records merged, not a blank sha', async (t) => {
  const f = await closeFloor(t);
  git('-C', f.repo, 'merge', '--ff-only', BRANCH);
  f.queued[0].onResult({ ...f.queued[0].plan, result: { ok: true } });
  assert.equal(f.card().closeMerge.state, 'merged');
  assert.match(f.card().closeMerge.sha, /^[0-9a-f]{7,40}$/, 'a real sha');
});

test('card 1981: a queued close where no merge ran records refused, never merged', async (t) => {
  const f = await closeFloor(t);
  // The worker branch is gone by the time the suite reports: nothing can merge.
  git('-C', f.repo, 'worktree', 'remove', '--force', f.wt);
  git('-C', f.repo, 'branch', '-D', BRANCH);
  f.queued[0].onResult({ ...f.queued[0].plan, result: { ok: true } });
  const cm = f.card().closeMerge;
  assert.equal(cm.state, 'refused', JSON.stringify(cm));
  assert.notEqual(cm.sha, '');
  assert.equal(head(f.repo), f.base, 'the target did not move');
});
