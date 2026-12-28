'use strict';

// What a done held on a typecheck with no verdict does when its card, its head or its piece changes while it waits.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  CARD, NO_VERDICT, floor, heldOn, endWait, routeUntil, assertHeldWithNoBlame, loadTs
} = require('../test-support/typecheck-no-verdict-fixture.cjs');

/** Both recorded waits, run out or not: the two halves of every "no further run" assertion. */
const WAITS = [['before the wait is over', () => {}], ['after the wait is over', (f) => { if (heldOn(f.hive)) endWait(f.hive); }]];

/** Routes a few passes; any run or replay the hive means to start has started by the last one. */
async function routePasses(hive) {
  for (let n = 0; n < 3; n++) await hive.routeSettled();
}

test('NEW: an evicted no-verdict run is re-run and counted once', async (t) => {
  const f = await floor(t, 'pass');
  const { DoneTypechecks } = loadTs('src/main/mergePreflight.ts');
  const { noVerdict } = loadTs('src/main/typecheckOutcome.ts');
  let real = 0;
  f.hive.doneTypechecks = new DoneTypechecks(async (worktree) => {
    if (worktree !== f.wt) return { outcome: 'passed', detail: '' };
    real++;
    return noVerdict('signal', 'stub', 1);
  }, () => true);
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  for (let n = 0; n < 300; n++) f.hive.doneTypechecks.take('/elsewhere', String(n));
  await Promise.all(f.hive.doneTypechecks.inFlight());
  await routePasses(f.hive);
  assert.equal(real, 1, 'eviction alone starts nothing before the wait is over');
  endWait(f.hive);
  await routeUntil(f.hive, () => f.rows(NO_VERDICT).length === 2);
  await routePasses(f.hive);
  assert.equal(real, 2);
  assert.equal(f.rows(NO_VERDICT).length, 2);
  assert.equal(heldOn(f.hive).typecheckRuns.length, 2);
});

test('NEW: a new head starts its own tries and wait', async (t) => {
  const f = await floor(t, 'kill');
  await f.send('a-done.json');
  endWait(f.hive);
  await routeUntil(f.hive, () => f.rows(NO_VERDICT).length === 2);
  const headB = f.commitMore();
  assert.ok(Date.parse(heldOn(f.hive).nextAt) > Date.now(), "the old head's wait is still running");
  await routeUntil(f.hive, () => f.rows(NO_VERDICT).length === 3);
  assert.equal(heldOn(f.hive).head, headB);
  assert.equal(heldOn(f.hive).typecheckRuns.length, 1, 'the tries restart at the new head');
  assert.deepEqual(f.bossMail(), [], 'the old head\'s runs do not count toward the mail');
});

test('NEW: a type-error hold whose next head is killed still re-runs and lands', async (t) => {
  const f = await floor(t, 'error');
  await f.send('a-done.json');
  assert.equal(heldOn(f.hive).piece, 'typecheck');
  f.setMode('kill');
  const headB = f.commitMore();
  await routeUntil(f.hive, () => heldOn(f.hive)?.piece === 'typecheckRun');
  assert.equal(heldOn(f.hive).head, headB);
  f.setMode('pass');
  endWait(f.hive);
  await routeUntil(f.hive, () => !heldOn(f.hive) && f.outboxEmpty());
  assert.equal(f.rows('held-done-piece-replayed').length, 1);
  assert.equal(f.rows('done-refused-typecheck').length, 1, 'only head A had type errors');
});

/** With no Camp repo to measure the branch in, the harness cannot derive tokens, so the done needs them typed. */
const unmeasurable = (f) => f.hive.setFfMergeDeps({ repos: { Camp: path.join(f.home, 'no-camp-repo') } });

const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'no change in wakes' };

test('NEW: a tokens hold turns into a typecheckRun hold, with its own tries, when the replayed done\'s check is killed', async (t) => {
  const f = await floor(t, 'pass', { project: 'PokeCamp' });
  unmeasurable(f);
  await f.send('a-done.json');
  assert.equal(heldOn(f.hive).piece, 'tokens');
  f.setMode('kill');
  f.patchCard({ tokens: TOKENS });
  // A restart drops the pass the first run cached, so the replayed done runs the check again.
  await f.restart();
  await routeUntil(f.hive, () => heldOn(f.hive)?.piece === 'typecheckRun');
  assert.equal(heldOn(f.hive).typecheckRuns.length, 1);
  assert.equal(f.rows(NO_VERDICT).length, 1);
});

test('a row the restarted manager has queued is read by f.rows', async (t) => {
  const f = await floor(t, 'pass');
  await f.restart();
  f.hive.appendLog({ kind: NO_VERDICT, id: CARD });
  // Read before any disk write can land: only the manager that queued the row holds it.
  assert.equal(f.rows(NO_VERDICT).length, 1);
});

test('NEW: a resent done missing tokens replaces the run hold', async (t) => {
  const f = await floor(t, 'kill', { project: 'PokeCamp', tokens: TOKENS });
  unmeasurable(f);
  await f.send('a-done.json');
  assert.equal(heldOn(f.hive).piece, 'typecheckRun');
  f.patchCard({ tokens: undefined });
  f.setMode('pass');
  f.commitMore();
  await f.send('b-done.json');
  assert.equal(heldOn(f.hive).piece, 'tokens');
  await routePasses(f.hive);
  assert.equal(f.runs(), 2, 'the tokens hold starts no further typecheck');
  assert.equal(f.rows('held-done-superseded').length, 1);
});

for (const [name, fields, told] of [['done', { status: 'done' }, false], ['merge false', { merge: false }, true]]) {
  for (const [when, pass] of WAITS) {
    test(`NEW: a closed card (both) stops the re-runs, before and after nextAt: ${name}, ${when}`, async (t) => {
      const f = await floor(t, 'kill');
      await f.send('a-done.json');
      assertHeldWithNoBlame(f);
      f.patchCard(fields);
      pass(f);
      await routePasses(f.hive);
      assert.equal(heldOn(f.hive), undefined);
      assert.equal(f.runs(), 1);
      assert.deepEqual(f.rows('held-done-piece-replayed'), []);
      assert.deepEqual(f.bossMail(), []);
      assert.equal(f.workerMail().filter((s) => /Held done dropped/.test(s)).length, told ? 1 : 0);
    });
  }
}

/** A send-back adds to the card's history; a declined or escalated card also goes back to todo. */
const SENT_BACK = { sendBackHistory: [{ at: '2026-12-06T04:00:00Z', reason: 'fix it' }] };
for (const [name, fields] of [['declined to todo', { status: 'todo' }], ['sent back while still doing', SENT_BACK], ['escalated to todo with a send-back', { status: 'todo', ...SENT_BACK }]]) {
  for (const [when, pass] of WAITS) {
    test(`NEW: a sent-back card drops the held done: ${name}, ${when}`, async (t) => {
      const f = await floor(t, 'kill');
      await f.send('a-done.json');
      assertHeldWithNoBlame(f);
      f.setMode('pass');
      f.patchCard(fields);
      pass(f);
      await routePasses(f.hive);
      assert.equal(heldOn(f.hive), undefined);
      assert.equal(f.runs(), 1, 'nothing re-runs for a card that moved on');
      assert.deepEqual(f.rows('held-done-piece-replayed'), []);
      assert.equal(f.workerMail().filter((s) => /Held done dropped/.test(s)).length, 1);
    });
  }
}

for (const [when, pass] of WAITS) {
  test(`NEW: a reassigned card drops the old worker's held done: ${when}`, async (t) => {
    const f = await floor(t, 'kill');
    await f.hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: f.home });
    await f.send('a-done.json');
    assertHeldWithNoBlame(f);
    f.setMode('pass');
    f.patchCard({ assignee: 'w2' });
    pass(f);
    await routePasses(f.hive);
    assert.equal(heldOn(f.hive), undefined);
    assert.equal(f.runs(), 1);
    assert.deepEqual(f.rows('held-done-piece-replayed'), []);
    assert.equal(f.workerMail().filter((s) => /Held done dropped/.test(s)).length, 1, 'the old worker is told');
  });
}

const PARKS = [
  ['blocked', (f) => f.patchCard({ status: 'blocked' })],
  ['parked by its worker', (f) => f.patchCard({ status: 'todo', workerWait: { kind: 'restart', reason: 'waits on a restart' } })],
  ['moved to todo by its own failed job result', (f) => assert.equal(f.hive.recordJobResult({ agentId: 'w1', cardId: CARD, move: true,
    entry: { id: 'j1', kind: 'unity', ok: false, summary: 'failed', logPath: '/l', resultPath: '/r', durationSec: 1, at: '2026-12-06T04:00:00Z' } }), 'moved')]
];
for (const [name, park] of PARKS) {
  test(`NEW: a park or job result keeps the hold: a card ${name}, and the re-runs go on`, async (t) => {
    const f = await floor(t, 'kill');
    await f.send('a-done.json');
    assertHeldWithNoBlame(f);
    park(f);
    await routePasses(f.hive);
    assert.equal(heldOn(f.hive)?.piece, 'typecheckRun');
    endWait(f.hive);
    await routeUntil(f.hive, () => f.rows(NO_VERDICT).length === 2);
    assert.equal(heldOn(f.hive)?.piece, 'typecheckRun');
    assert.equal(f.workerMail().filter((s) => /Held done dropped/.test(s)).length, 0);
  });
}

test('NEW: a done sent on a card already in todo keeps its run hold', async (t) => {
  const f = await floor(t, 'kill', { status: 'todo' });
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  await routePasses(f.hive);
  assert.equal(heldOn(f.hive)?.piece, 'typecheckRun');
});

test('NEW: a card patch does not replay a run hold', async (t) => {
  const f = await floor(t, 'kill');
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  f.setMode('pass');
  fs.writeFileSync(path.join(f.home, 'hive', 'agents', 'w1', 'outbox', 'patch.json'),
    JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: CARD, notesAppend: 'still here' } }));
  await routePasses(f.hive);
  assert.match(String(f.hive.tasks().tasks.find((c) => c.id === CARD).notes), /still here/);
  assert.equal(heldOn(f.hive)?.piece, 'typecheckRun');
  assert.equal(f.runs(), 1);
  assert.deepEqual(f.rows('held-done-piece-replayed'), []);
});
