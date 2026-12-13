'use strict';

// An engine park holds a card until Camp reads a turn from that engine after the park, so a card that needs a
// real Antigravity turn waits for one instead of being rechecked by hand after every restart. The Boss may park.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { computeWaitingOn, cardColumn, releaseWorkerWaitsPlan, waitLabel } = loadTs('src/shared/waitingOn.ts');

const NOW = '2026-12-12T16:00:00.000Z';
const card = (id, extra = {}) => ({
  id, title: `T ${id}`, status: 'todo', assignee: 'bulba', project: 'PokeCamp', priority: 'medium', kind: 'research',
  dependsOn: [], createdAt: '2026-12-01T00:00:00.000Z', ...extra
});
const plan = (tasks, body, isBoss) => planTaskMessage({ act: 'task-patch', body, sender: isBoss ? 'god' : 'bulba', isBoss, tasks, now: NOW, poolWorkers: 3 });
const applied = (tasks, p) => tasks.map((t) => t.id !== p.id ? t
  : Object.fromEntries(Object.entries({ ...t, ...p.patch }).filter(([, v]) => v !== undefined)));
const ENGINE = { kind: 'engine', engine: 'antigravity' };

test('a worker parks its card on an Antigravity turn: blocked, labelled, released only by a turn after the park', () => {
  const tasks = [card('check', { status: 'doing' })];
  const p = plan(tasks, { id: 'check', waitingOn: ENGINE }, false);
  assert.equal(p.ok, true, p.reason);
  const ledger = applied(tasks, p);
  const c = ledger[0];
  assert.equal(c.status, 'todo');
  assert.deepEqual(computeWaitingOn(c, ledger), [{ kind: 'engine', engine: 'antigravity' }]);
  assert.equal(cardColumn(c, ledger), 'blocked');
  assert.equal(waitLabel({ kind: 'engine', engine: 'antigravity' }), 'antigravity turn');

  const parkedAt = Date.parse(NOW);
  assert.deepEqual(releaseWorkerWaitsPlan(ledger, { now: NOW }), [], 'no turn read yet');
  assert.deepEqual(releaseWorkerWaitsPlan(ledger, { now: NOW, appStart: true, engineTurns: { antigravity: parkedAt - 60_000 } }), [], 'a turn from before the park does not count, nor does a restart');
  const released = releaseWorkerWaitsPlan(ledger, { now: NOW, engineTurns: { antigravity: parkedAt + 60_000 } });
  assert.deepEqual(released.map((r) => r.id), ['check']);
  assert.match(released[0].note, /antigravity turn at 2026-12-12T16:01:00.000Z/);
});

test('an engine park names a known engine and takes no other keys', () => {
  const tasks = [card('check')];
  for (const waitingOn of [{ kind: 'engine' }, { kind: 'engine', engine: 'codex' }, { kind: 'engine', engine: 'antigravity', until: NOW }]) {
    const p = plan(tasks, { id: 'check', waitingOn }, false);
    assert.equal(p.ok, false, JSON.stringify(waitingOn));
  }
});

test('the Boss parks any open card, on a date or an engine, and a doing card goes back to todo', () => {
  const tasks = [card('mine', { assignee: 'god', status: 'doing' }), card('theirs')];
  const onEngine = plan(tasks, { id: 'mine', waitingOn: ENGINE }, true);
  assert.equal(onEngine.ok, true, onEngine.reason);
  assert.equal(onEngine.patch.status, 'todo');
  assert.equal(onEngine.patch.workerWait.kind, 'engine');
  const onDate = plan(tasks, { id: 'theirs', waitingOn: { kind: 'date', until: '2026-12-19T16:00:00Z' } }, true);
  assert.equal(onDate.ok, true, onDate.reason);
  assert.equal(onDate.patch.workerWait.until, '2026-12-19T16:00:00.000Z');
});
