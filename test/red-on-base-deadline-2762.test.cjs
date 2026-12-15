'use strict';

// Card 2762: a testsReady base check that never settles must not hold the worker forever: the check ends within a
// bound, the hold lifts, and the worker is told the result.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const DEADLINE_MS = 40;
const WAIT_LIMIT_MS = 3000;

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-base-deadline-'));
  t.after(() => rmTree(home));
  const wt = path.join(home, 'wt');
  const git = (...args) => execFileSync('git', ['-C', wt, ...args], { encoding: 'utf8' }).trim();
  fs.mkdirSync(wt, { recursive: true });
  git('init', '-q', '-b', 'w');
  fs.writeFileSync(path.join(wt, 'a.txt'), 'x');
  git('add', '.');
  git('-c', 'user.name=T', '-c', 'user.email=t@e.x', 'commit', '-qm', 'work');
  const head = git('rev-parse', 'HEAD');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Creed', provider: 'claude', cwd: home });
  hive.writeTasks(['c1', 'c2'].map((id) => ({ id, title: 'Fix ' + id, assignee: 'worker-1', status: 'doing', dependsOn: [], createdAt: '2026-12-06T00:00:00Z' })));
  hive.setRedOnBaseDeps({ run: () => new Promise(() => {}), deadlineMs: DEADLINE_MS });
  const observed = [];
  hive.setTestsReadyObserver((sender, cardId, ready) => observed.push([sender, cardId, ready.head]));
  const root = path.join(home, 'hive');
  const send = (msg) => {
    fs.writeFileSync(path.join(root, 'agents', 'worker-1', 'outbox', Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  const ready = { branch: 'w', worktree: wt, head, then: 'implement', uncovered: [] };
  const card1 = () => hive.tasks().tasks.find((c) => c.id === 'c1');
  const mailSubjects = () => hive.inbox('worker-1').map((m) => m.subject);
  const logRows = (kind) => hive.logTail(500).filter((r) => r.kind === kind);
  return { hive, send, ready, card1, observed, mailSubjects, logRows };
}

test('a base check that hangs ends at the deadline, lifts the hold and tells the worker', async (t) => {
  const f = await floor(t);
  f.send({ to: 'harness', act: 'task-patch', body: { id: 'c1', testsReady: f.ready } });
  f.send({ to: 'god-1', act: 'done', subject: 'c1 done', body: 'ready.', cardId: 'c1' });
  assert.equal(f.logRows('done-held-base-check').length, 1, 'held while the check runs');
  const settled = await Promise.race([
    f.hive.redOnBaseSettled().then(() => true),
    new Promise((r) => setTimeout(() => r(false), WAIT_LIMIT_MS))
  ]);
  assert.equal(settled, true, 'the check never settled');
  assert.ok(f.mailSubjects().some((s) => /base check/i.test(s) && /timed out|did not finish/i.test(s)), f.mailSubjects().join(' | '));
  assert.ok(f.card1().testsReady, 'testsReady kept: an unrunnable check changes nothing');
  // A held done re-arms the checkpoint once; the real observer dedupes an in-flight card+head signal (testsCheckpoint.observe).
  assert.deepEqual([...new Set(f.observed.map((o) => JSON.stringify(o)))].map((o) => JSON.parse(o)), [['worker-1', 'c1', f.ready.head]], 'the checkpoint starts after the bounded check');
  f.send({ to: 'god-1', act: 'done', subject: 'c1 done', body: 'ready.', cardId: 'c1' });
  assert.equal(f.logRows('done-held-base-check').length, 1, 'a done after the deadline is no longer held');
});

test('a hung base check holds only the card it runs on, not the worker\'s other cards', async (t) => {
  const f = await floor(t);
  f.send({ to: 'harness', act: 'task-patch', body: { id: 'c1', testsReady: f.ready } });
  f.send({ to: 'god-1', act: 'done', subject: 'c2 done', body: 'ready.', cardId: 'c2' });
  assert.equal(f.logRows('done-held-base-check').length, 0, 'c2 done held by the check on c1');
  f.send({ to: 'god-1', act: 'done', subject: 'c1 done', body: 'ready.', cardId: 'c1' });
  assert.equal(f.logRows('done-held-base-check').length, 1, 'c1 done still held');
});

// Card lokiqd: a done that names no card. With two open cards it is ambiguous and refused ('names no card'), never held by
// another card's base check; with exactly one open card the harness stamps that card on it, and the check on it holds it.
test('a cardless done with two open cards is refused as naming no card, not held by the base check', async (t) => {
  const f = await floor(t);
  f.send({ to: 'harness', act: 'task-patch', body: { id: 'c1', testsReady: f.ready } });
  f.send({ to: 'god-1', act: 'done', subject: 'something done', body: 'no card named here.' });
  assert.deepEqual(f.mailSubjects().filter((s) => !/^Base check running/.test(s)), ['Done refused: it names no card']);
  assert.equal(f.logRows('done-held-base-check').length, 0, 'not held by the check on c1');
  assert.equal(f.hive.heldDones.size, 0, 'while the check runs, nothing is parked for it (settling would replay anything parked)');
  await Promise.race([f.hive.redOnBaseSettled(), new Promise((r) => setTimeout(r, WAIT_LIMIT_MS))]);
  assert.equal(f.logRows('done-held-base-check').length, 0, 'nothing was parked for c1');
  assert.equal(f.hive.heldDones.size, 0, 'no held done is left for any card once the check settled');
  assert.equal(f.hive.heldDones.has('c1'), false, 'the cardless done was not parked under c1');
});

test('a cardless done from a worker whose only open card is on a base check is stamped to it and held', async (t) => {
  const f = await floor(t);
  f.hive.writeTasks(f.hive.tasks().tasks.map((c) => (c.id === 'c2' ? { ...c, status: 'done' } : c)));
  f.send({ to: 'harness', act: 'task-patch', body: { id: 'c1', testsReady: f.ready } });
  f.send({ to: 'god-1', act: 'done', subject: 'something done', body: 'no card named here.' });
  assert.equal(f.logRows('done-held-base-check').length, 1, 'the only open card is c1: the done is held by its check');
  assert.ok(f.mailSubjects().some((s) => /testsReady is being checked against the merge base/i.test(s)), f.mailSubjects().join(' | '));
});
