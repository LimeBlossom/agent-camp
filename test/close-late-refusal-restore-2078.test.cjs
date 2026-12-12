'use strict';

// Card task-20261206104823-2078: a Boss close queued behind the Camp suite whose merge is refused late restores the
// pre-close card (no result, tokens or coverage applied), leaves it blocked, and records the refusal as closeMerge.
// Tests only: the behaviour shipped in card 2074 (hive.ts queueCloseSuite, leftOpen && late && !lateDecline).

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

const { HiveManager } = loadTs('src/main/hive.ts');
const CARD = 'close2078';
const BRANCH = `bulbasaur/${CARD}`;
const PRE_TOKENS = { net: 'lower', adds: 'nothing', removes: 'a helper', payer: 'worker', reason: 'pre-close fixture' };
const CLOSE_TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'close fixture' };
const PRE_NOTES = 'ready; awaiting boss merge';
const COVERAGE = 'COVERAGE-LINE-2078';

// A Camp repo with the worker branch ready to merge, and a Boss close whose merge queues behind the suite. The suite
// cannot run in a fixture repo, so queueCampSuite hands its callback the verdict; everything after it is real.
async function queuedClose(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'close-late-refusal-2078-'));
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
  const before = {
    id: CARD, title: 'Close', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', tokens: PRE_TOKENS, dependsOn: [],
    createdAt: '2026-12-05T10:00:00.000Z', brief: `Branch ${BRANCH} @ ${tip} (worktree ${wt}), base lime/local ${base}.`, notes: PRE_NOTES
  };
  hive.writeTasks([before]);
  const queued = [];
  hive.queueCampSuite = (plan, _isCurrent, onResult) => { queued.push({ plan, onResult }); };
  const outbox = path.join(home, 'hive', 'agents', 'god', 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.writeFileSync(path.join(outbox, 'edit-c1.json'), JSON.stringify({
    to: 'harness', act: 'task-patch', receiptId: 'edit-c1',
    body: { id: CARD, status: 'done', tokens: CLOSE_TOKENS, result: 'ok', notesAppend: COVERAGE }
  }));
  hive.routeOnce();
  await hive.campSuiteQueue;
  const card = () => hive.tasks().tasks.find((x) => x.id === CARD);
  return { hive, repo, wt, base, tip, before, queued, card };
}

test('2078: a queued close refused late restores the pre-close card and records the refusal', async (t) => {
  const f = await queuedClose(t);
  assert.equal(f.queued.length, 1, 'the close queued its merge behind the suite');
  const applied = f.card();
  assert.equal(applied.status, 'done', 'the close patch applied before the merge ran');
  assert.equal(applied.result, 'ok');
  assert.match(applied.notes, new RegExp(COVERAGE), 'the close patch carried its coverage line');
  // The worker branch is gone by the time the suite reports: the queued merge is refused.
  git('-C', f.repo, 'worktree', 'remove', '--force', f.wt);
  git('-C', f.repo, 'branch', '-D', BRANCH);
  f.queued[0].onResult({ ...f.queued[0].plan, result: { ok: true } });
  const after = f.card();
  assert.notEqual(after.status, 'done', JSON.stringify(after));
  assert.equal(after.result, undefined, 'no result applied');
  assert.deepEqual(after.tokens, PRE_TOKENS, 'tokens are the pre-close ones');
  assert.doesNotMatch(JSON.stringify(after), new RegExp(COVERAGE), 'no coverage applied');
  assert.equal(after.brief, f.before.brief, 'the brief is untouched');
  assert.equal(after.closeMerge.state, 'refused', JSON.stringify(after.closeMerge));
  assert.match(after.closeMerge.reason, /names no branch this close can merge/, 'the outcome names the refusal');
  assert.equal(head(f.repo), f.base, 'the target did not move');
});

test('2078: the restored card keeps its pre-close notes and gains only the refusal line', async (t) => {
  const f = await queuedClose(t);
  git('-C', f.repo, 'worktree', 'remove', '--force', f.wt);
  git('-C', f.repo, 'branch', '-D', BRANCH);
  f.queued[0].onResult({ ...f.queued[0].plan, result: { ok: true } });
  const notes = f.card().notes;
  assert.match(notes, new RegExp(`^${PRE_NOTES}`), 'the pre-close note comes first');
  assert.match(notes, /queued close merge refused, card left open/);
  assert.doesNotMatch(notes, new RegExp(COVERAGE));
});
