'use strict';

require('../test-support/fixture-identity.cjs');

/** A testsReady under its base check keeps the worker's session: the checkpoint that follows restarts it to implement.
 *  Closed as card-finished instead (task-20261222222751-735), the checkpoint found no live session and the
 *  tests-only head went to review. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { TodoNudger } = loadTs('src/main/todoNudge.ts');
const { openCards } = loadTs('src/shared/openCards.ts');
const { workerHasBusyCards } = loadTs('src/main/poolAssignment.ts');

const card = (id, extra = {}) => ({ id, title: id, assignee: 'w1', status: 'todo', dependsOn: [], createdAt: '2026-12-06T00:00:00Z', ...extra });

/** A worker with a finished card and the card whose testsReady is being checked; `settle` ends the check. */
async function floor(t, { then = 'implement', others = [card('old', { status: 'done' })] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-base-check-session-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Creed', provider: 'claude', cwd: home });
  let end;
  hive.setRedOnBaseDeps({ run: () => new Promise((resolve) => { end = resolve; }), deadlineMs: 600_000 });
  // The checkpoint itself, still running after the check has settled.
  let checkpointDone;
  const inCheckpoint = new Promise((reached) => {
    hive.setTestsReadyObserver(() => new Promise((resolve) => { checkpointDone = () => resolve(true); reached(); }));
  });
  const ready = { branch: 'w', worktree: home, head: 'a'.repeat(40), then, uncovered: [] };
  hive.writeTasks([...others, card('c1', { testsReady: ready })]);
  hive.checkRedOnBase('w1', 'c1', ready);
  const settle = async () => { end(null); await inCheckpoint; };
  const finish = async () => { checkpointDone(); await Promise.all([...hive.redOnBaseRuns]); };
  return { hive, settle, finish };
}

/** A live, stopped worker session that reported a done, facts split as todoNudgeFacts splits them. */
function session(hive) {
  const jobs = [];
  const closes = [];
  const nudges = [];
  const ledger = () => hive.tasks().tasks;
  const nudger = new TodoNudger({
    facts: (id) => ({
      eligible: true, hasMail: false, canClose: true, memoryUpdated: true,
      finishedCards: ledger().filter((c) => c.assignee === id && c.status === 'done'),
      ...hive.offerCards(id, openCards(id, ledger()))
    }),
    close: (_id, cards) => { closes.push(cards.map((c) => c.id)); return true; },
    nudge: (_id, cards) => { nudges.push(cards.map((c) => c.id)); return true; },
    ignored: () => {},
    scheduler: { set: (fn) => jobs.push(fn) - 1, clear: (h) => { jobs[h] = null; } }
  });
  const tick = () => { for (const [h, fn] of [...jobs.entries()]) if (fn && jobs[h]) { jobs[h] = null; fn(); } };
  const stop = () => { nudger.noteDone('w1'); nudger.noteHook('w1', 'Stop'); tick(); };
  return { nudger, closes, nudges, stop, tick };
}

test('no card-close while the base check runs or before its checkpoint ends', async (t) => {
  const { hive, settle, finish } = await floor(t);
  const s = session(hive);
  s.stop();
  assert.deepEqual(s.closes, [], 'check running');
  assert.equal(s.nudger.shouldClose('w1'), false);
  await settle();
  s.tick();
  assert.deepEqual(s.closes, [], 'checkpoint still running');
  await finish();
  assert.equal(hive.offerCards('w1', []).awaitingCheck, undefined);
});

test('another card neither closes the waiting session nor is named in it', async (t) => {
  const { hive } = await floor(t, { others: [card('next')] });
  const s = session(hive);
  s.stop();
  assert.deepEqual([s.closes, s.nudges], [[], []]);
});

test('a testsReady that asks for no implement session keeps nothing', async (t) => {
  const { hive } = await floor(t, { then: 'review' });
  const s = session(hive);
  s.stop();
  assert.equal(s.closes.length, 1);
});

test('the pool counts a live worker under a base check as busy', async (t) => {
  const { hive } = await floor(t, { others: [] });
  const cards = hive.tasks().tasks;
  assert.equal(workerHasBusyCards('w1', cards, undefined, true), true);
  assert.equal(workerHasBusyCards('w1', cards, undefined, false), false, 'no session to restart');
  assert.equal(workerHasBusyCards('w1', cards, undefined, true, undefined, 'c1'), false, 'the card being asked about');
});
