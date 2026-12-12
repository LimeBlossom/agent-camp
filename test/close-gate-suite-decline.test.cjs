'use strict';

// Close gate (card 1888): a Boss close must not merge a branch the full-suite auto-merge check declined.
// The decline is a typed field on the card, the worker gets it at once, and a done at the declined head is refused.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { suiteDeclineDetail } = loadTs('src/main/hive.ts');

const CARD = 'gate1888';
const BRANCH = `bulbasaur/${CARD}`;
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const FAILING = ['test/restart-pending-followups.test.cjs: f2', 'test/other.test.cjs: g1 > g2'];
const REASON = 'Full Camp suite found regressions against 52e7cc98:\n- test/restart-pending-followups.test.cjs: f2\n- test/other.test.cjs: g1 > g2';
const DECLINE = { repo: '/r', branch: BRANCH, head: 'a'.repeat(40), failing: ['test/restart-pending-followups.test.cjs: f2'], reason: REASON, at: '2026-12-05T12:00:00Z' };

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

// Planner level. The branch-head reader answers one of three typed states: a head, gone, or unreadable.

const card = (over = {}) => ({ id: CARD, title: 'T', assignee: 'w1', status: 'blocked', dependsOn: [], createdAt: '2026-12-05T10:00:00Z', suiteDecline: DECLINE, ...over });
const headAt = (sha) => () => ({ state: 'head', sha });
const closePlan = (body, branchHead, sender = 'god') => planTaskMessage({
  act: 'task-patch', sender, isBoss: sender === 'god', tasks: [card()], now: '2026-12-05T12:01:00Z',
  body: { id: CARD, status: 'done', ...body }, branchHead
});

test('a Boss done at the declined head is refused with the failing test names', () => {
  const p = closePlan({ result: 'ok' }, headAt(DECLINE.head));
  assert.equal(p.ok, false);
  assert.match(p.reason, /restart-pending-followups\.test\.cjs: f2/);
  assert.match(p.reason, /declined/i);
});

test('a done after the branch head moved is not refused', () => {
  const p = closePlan({ result: 'ok' }, headAt('b'.repeat(40)));
  assert.equal(p.ok, true, p.reason);
});

test('a done after the branch is gone (merged and deleted) is not refused', () => {
  const p = closePlan({ result: 'ok' }, () => ({ state: 'gone' }));
  assert.equal(p.ok, true, p.reason);
});

test('a done whose declined head cannot be read is refused (fails closed), not skipped', () => {
  const p = closePlan({ result: 'ok' }, () => ({ state: 'unreadable' }));
  assert.equal(p.ok, false);
  assert.match(p.reason, /could not be read/);
  assert.match(p.reason, new RegExp(BRANCH));
});

test('a done with no branch-head reader at all is refused while a decline is open (fails closed)', () => {
  const p = closePlan({ result: 'ok' }, undefined);
  assert.equal(p.ok, false);
  assert.match(p.reason, /could not be read/);
});

test('a merge:false close is allowed over a decline, even when the head is unreadable', () => {
  const p = closePlan({ result: 'Dropped', merge: false }, () => ({ state: 'unreadable' }));
  assert.equal(p.ok, true, p.reason);
});

test('a worker cannot clear or forge the decline through a patch', () => {
  const p = planTaskMessage({ act: 'task-patch', sender: 'w1', isBoss: false, tasks: [card()], now: '2026-12-05T12:01:00Z', body: { id: CARD, suiteDecline: null, notesAppend: 'x' } });
  assert.equal(p.ok, false);
  assert.match(p.reason, /suiteDecline/);
});

// Harness level.

async function floor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'close-gate-'));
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
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  const brief = `Branch ${BRANCH} @ ${tip} (worktree ${wt}), base lime/local ${base}.`;
  hive.writeTasks([{
    id: CARD, title: 'Gate', assignee: 'bulbasaur', status: 'blocked', project: 'PokeCamp', tokens: TOKENS, dependsOn: [],
    createdAt: '2026-12-05T10:00:00.000Z', brief, notes: 'ready; awaiting boss merge'
  }]);
  const outbox = path.join(home, 'hive', 'agents', 'god', 'outbox');
  let n = 0;
  const close = async (body = {}) => {
    const rid = `edit-g${n++}`;
    fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
    fs.writeFileSync(path.join(outbox, `${rid}.json`), JSON.stringify({ to: 'harness', act: 'task-patch', receiptId: rid, body: { id: CARD, status: 'done', tokens: TOKENS, ...body } }));
    hive.routeOnce();
    await hive.campSuiteQueue;
    const f = path.join(outbox, '.receipts', `${rid}.json`);
    return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  };
  // The suite's typed verdict: the failing names travel as a list, the reason is prose for the mail.
  const decline = (failing = FAILING, reason = REASON) => {
    const msg = hive.normalize({ to: 'boss', act: 'done', subject: `${CARD} done`, body: brief }, 'bulbasaur');
    const evidence = { repo, base, candidate: tip, result: { ok: false, reason, failing } };
    return hive.autoFfMergeOnDone('bulbasaur', msg, hive.tasks().tasks, false, evidence);
  };
  const c = () => hive.tasks().tasks.find((x) => x.id === CARD);
  return { hive, repo, wt, base, tip, close, decline, card: c };
}

test('a suite decline is recorded on the card with the head and failing names, and the card goes back to todo (card 2478)', async (t) => {
  const f = await floor(t);
  f.decline();
  const d = f.card().suiteDecline;
  assert.equal(d.head, f.tip);
  assert.equal(d.branch, BRANCH);
  assert.deepEqual(d.failing, FAILING);
  assert.equal(f.card().status, 'todo');
});

test('the recorded failing list is the suite typed list: a stray "- " line in the reason is not a test', async (t) => {
  const f = await floor(t);
  f.decline(['test/a.test.cjs: f2'], 'Full Camp suite found regressions against 52e7cc98:\n- test/a.test.cjs: f2\n- retry: the runner was re-run once');
  assert.deepEqual(f.card().suiteDecline.failing, ['test/a.test.cjs: f2']);
});

test('a suite decline with failing names but no "- " bullet in the reason is still recorded and reopens the card', async (t) => {
  const f = await floor(t);
  f.decline(['test/a.test.cjs: f2'], 'Full Camp suite found regressions against 52e7cc98.');
  assert.deepEqual(f.card().suiteDecline.failing, ['test/a.test.cjs: f2']);
  assert.equal(f.card().status, 'todo');
});

test('a suite that could not verify (no typed failing names) records nothing and does not reopen', async (t) => {
  const f = await floor(t);
  f.decline([], 'Full Camp suite could not verify aaaaaaaa: the test runner did not report a complete, nonempty suite');
  assert.equal(f.card().suiteDecline, undefined);
  assert.notEqual(f.card().status, 'done');
});

test('decline then Boss done at the same head: refused with the names, nothing merged', async (t) => {
  const f = await floor(t);
  f.decline();
  const r = await f.close({ result: 'ok' });
  assert.equal(r.outcome, 'refused');
  assert.match(r.reason, /restart-pending-followups\.test\.cjs: f2/);
  assert.equal(f.card().status, 'todo');
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), f.base);
});

test('decline then Boss done when the declined branch can no longer be read: refused, nothing merged', async (t) => {
  const f = await floor(t);
  f.decline();
  const moved = `${f.repo}-moved`;
  fs.renameSync(f.repo, moved);
  t.after(() => { if (fs.existsSync(moved)) fs.renameSync(moved, f.repo); });
  f.hive.patchTask(CARD, { status: 'blocked' });
  const r = await f.close({ result: 'ok' });
  assert.equal(r.outcome, 'refused');
  assert.match(r.reason, /could not be read/);
  assert.notEqual(f.card().status, 'done');
});

test('decline then a new head: the close is applied, is queued behind the suite on the new head, and the card stays blocked', async (t) => {
  const f = await floor(t);
  f.decline();
  fs.writeFileSync(path.join(f.wt, 'fix2.txt'), 'fix2\n');
  git(f.wt, 'add', 'fix2.txt');
  git(f.wt, 'commit', '-qm', 'fix: again');
  const newHead = git(f.wt, 'rev-parse', 'HEAD');
  f.hive.patchTask(CARD, { status: 'blocked' });
  const r = await f.close({ result: 'ok' });
  assert.equal(r.outcome, 'applied', r.reason);
  assert.equal(r.applied.status, 'done');
  // The fixture repo has no suite files, so the suite on the new head cannot verify it: the close holds the card blocked.
  assert.notEqual(f.card().status, 'done');
  assert.match(f.card().notes, new RegExp(`could not verify ${newHead.slice(0, 8)}`));
});

test('decline then merge:false close is allowed', async (t) => {
  const f = await floor(t);
  f.decline();
  const r = await f.close({ merge: false, result: 'Dropped' });
  assert.equal(r.outcome, 'applied', r.reason);
  assert.equal(f.card().status, 'done');
});

// A non-close suite decline: the card carries the head and failing names back to the worker (card 2478: no mail).
test('a suite decline on a done puts the declined head and failing names on the card and sends it back to todo', async (t) => {
  const f = await floor(t);
  f.decline();
  assert.equal(f.hive.inbox('bulbasaur').length, 0, 'the worker is not mailed');
  const notes = String(f.card().notes ?? '');
  assert.match(notes, /Camp full-suite check declined/);
  assert.match(notes, new RegExp(f.tip.slice(0, 8)));
  assert.match(notes, /restart-pending-followups\.test\.cjs: f2/);
  assert.equal(f.card().status, 'todo');
});

test('the decline mail detail names the head, and says so when no failing test is named', () => {
  assert.equal(suiteDeclineDetail('a'.repeat(40), []), ' Declined head aaaaaaaa; failing tests not named.');
  assert.equal(suiteDeclineDetail('a'.repeat(40), ['', 'test/x.test.cjs: y']), ' Declined head aaaaaaaa; failing: test/x.test.cjs: y.');
});

test('a routed done that intake never timed falls back to its own created_at and logs the fallback', async (t) => {
  const f = await floor(t);
  const logs = [];
  const appendLog = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); appendLog(e); };
  assert.doesNotThrow(() => f.decline());
  assert.equal(f.card().suiteDecline.head, f.tip);
  const fallback = logs.filter((e) => e.kind === 'done-written-at-fallback');
  assert.equal(fallback.length, 1, JSON.stringify(logs.map((e) => e.kind)));
  assert.equal(fallback[0].from, 'bulbasaur');
});
