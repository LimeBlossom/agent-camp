'use strict';

require('../test-support/fixture-identity.cjs');

// Close-decline follow-up (1880): a Boss close answers with the merge outcome, reopens only on declines the
// worker can act on, never loops, and the Boss mail no longer says the worker was not mailed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const CARD = 'close-r2';
const BRANCH = `bulbasaur/${CARD}`;
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

async function floor(t, { conflict = false, dirty = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'close-r2-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'camp-repo');
  const wt = path.join(root, 'worker-wt');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  fs.writeFileSync(path.join(wt, 'fix.txt'), 'fix\n');
  git(wt, 'add', 'fix.txt');
  git(wt, 'commit', '-qm', 'fix: the thing');
  const tip = git(wt, 'rev-parse', 'HEAD');
  if (conflict) {
    fs.writeFileSync(path.join(repo, 'fix.txt'), 'conflicting work\n');
    git(repo, 'add', 'fix.txt');
    git(repo, 'commit', '-qm', 'conflicting work');
  }
  if (dirty) fs.writeFileSync(path.join(repo, 'fix.txt'), 'lime is editing this\n');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD, title: 'Close r2', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', tokens: TOKENS, dependsOn: [],
    createdAt: '2026-11-22T03:00:00.000Z',
    brief: `Branch ${BRANCH} @ ${tip} (worktree ${wt}), base lime/local ${base}.`,
    notes: 'ready; awaiting boss merge'
  }]);
  const outbox = path.join(home, 'hive', 'agents', 'god', 'outbox');
  let n = 0;
  const close = async (body = {}) => {
    const rid = `edit-c${n++}`;
    fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
    fs.writeFileSync(path.join(outbox, `${rid}.json`), JSON.stringify({ to: 'harness', act: 'task-patch', receiptId: rid, body: { id: CARD, status: 'done', tokens: TOKENS, ...body } }));
    hive.routeOnce();
    await hive.campSuiteQueue;
    const f = path.join(outbox, '.receipts', `${rid}.json`);
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  };
  const card = () => hive.tasks().tasks.find((c) => c.id === CARD);
  return { home, repo, wt, base, tip, hive, close, card };
}

test('a close whose merge declines synchronously answers ok:false with the reason, never a plain ok', async (t) => {
  const f = await floor(t, { dirty: true });
  const r = await f.close();
  assert.ok(r, 'a receipt exists');
  assert.equal(r.outcome, 'refused');
  assert.match(r.reason, /merge|declin|fetch/i);
});

test('a Boss close whose rebase conflicts holds the card for the Boss and mails the worker nothing', async (t) => {
  const f = await floor(t, { conflict: true });
  await f.close();
  // A Boss close never mails the worker (card 1962): the decline holds the card open for the Boss.
  assert.equal(f.card().status, 'todo');
  const toBoss = f.hive.inbox('god').filter((m) => m.from === 'harness' && /AUTO-MERGE AT CLOSE declined/.test(m.subject || ''));
  assert.equal(toBoss.length, 1, JSON.stringify(f.hive.inbox('god').map((m) => m.subject)));
  assert.match(toBoss[0].body, /not mailed/);
  assert.doesNotMatch(toBoss[0].body, /will resend done/);
  // Only the worker can resolve its own conflict (card 2152): the mail says so instead of "merge by hand".
  assert.match(toBoss[0].body, /back to todo for bulbasaur to rebase/i);
  assert.doesNotMatch(toBoss[0].body, /merge it by hand/i);
  const toWorker = f.hive.inbox('bulbasaur').filter((m) => m.from === 'harness');
  assert.equal(toWorker.length, 0, 'a refused Boss close mails the worker nothing');
});

test('a camp-suite failure the worker cannot fix holds for the Boss and leaves the card open', async (t) => {
  const f = await floor(t);
  await f.close();
  assert.notEqual(f.card().status, 'done', 'a close whose merge did not happen leaves the card open');
  assert.doesNotMatch(String(f.card().notes), /close reopened/);
  assert.equal(f.hive.inbox('bulbasaur').filter((m) => m.from === 'harness').length, 0);
  const toBoss = f.hive.inbox('god').filter((m) => m.from === 'harness' && /AUTO-MERGE AT CLOSE/.test(m.subject || ''));
  assert.equal(toBoss.length, 1);
  assert.match(toBoss[0].body, /Merge it by hand/);
});

test('a merge:false close leaves the card done and mails nothing', async (t) => {
  const f = await floor(t, { conflict: true });
  await f.close({ merge: false, result: 'Dropped' });
  assert.equal(f.card().status, 'done');
  assert.equal(f.hive.inbox('bulbasaur').filter((m) => m.from === 'harness').length, 0);
});

async function movedTarget(t, busy) {
  const f = await floor(t);
  fs.writeFileSync(path.join(f.repo, 'other.txt'), 'other\n');
  git(f.repo, 'add', 'other.txt');
  git(f.repo, 'commit', '-qm', 'target moved');
  if (busy) {
    f.hive.writeTasks([...f.hive.tasks().tasks, { id: 'other-card', title: 'o', assignee: 'bulbasaur', status: 'doing', dependsOn: [], createdAt: '2026-11-22T03:00:00.000Z' }]);
    f.hive.setLiveAgentSource(() => ['bulbasaur']);
  }
  return f;
}

test('an idle worker\'s branch is rebased in its linked worktree before the close falls back to rework', async (t) => {
  const f = await movedTarget(t, false);
  await f.close();
  assert.notEqual(git(f.wt, 'rev-parse', 'HEAD'), f.tip, 'the branch was rebased onto the moved target');
});

test('a worker busy on another card is not rebased under; a clean rebase merges from scratch with no mail', async (t) => {
  const f = await movedTarget(t, true);
  const suited = [];
  f.hive.campSuiteRunner = async (plan) => { suited.push(plan.candidate); return { ok: true, line: '# pass 1\n# fail 0' }; };
  await f.close();
  assert.equal(git(f.wt, 'rev-parse', 'HEAD'), f.tip, 'the worktree HEAD was left alone');
  assert.equal(git(f.repo, 'rev-parse', BRANCH), f.tip, 'the worker branch ref was left alone');
  assert.equal(suited.length, 1);
  assert.notEqual(suited[0], f.tip, 'the suite ran on the scratch rebase');
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), suited[0], 'the target took the scratch rebase');
  assert.equal(git(f.repo, 'status', '--porcelain'), '');
  assert.equal(f.hive.inbox('bulbasaur').filter((m) => m.from === 'harness').length, 0);
});

test('a worker busy on another card with a conflicting rebase is left alone and the close holds', async (t) => {
  const f = await floor(t, { conflict: true });
  f.hive.writeTasks([...f.hive.tasks().tasks, { id: 'other-card', title: 'o', assignee: 'bulbasaur', status: 'doing', dependsOn: [], createdAt: '2026-11-22T03:00:00.000Z' }]);
  f.hive.setLiveAgentSource(() => ['bulbasaur']);
  await f.close();
  assert.equal(git(f.wt, 'rev-parse', 'HEAD'), f.tip, 'the worktree was left alone');
  assert.equal(f.card().status, 'todo');
  assert.equal(f.hive.inbox('bulbasaur').filter((m) => m.from === 'harness').length, 0);
});
