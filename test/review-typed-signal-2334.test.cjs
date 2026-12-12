'use strict';

// Card 2334: a patch that leaves a todo card todo never requests review, whatever its note says; a worker done still does.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { isCardBlocked } = loadTs('src/shared/waitingOn.ts');
const { openCards } = loadTs('src/shared/openCards.ts');

const card = (status, extra = {}) => ({ id: 'a', title: 'T', status, assignee: 'bulbasaur', dependsOn: [], ...extra });
const plan = (tasks, body, sender = 'god', isBoss = true) =>
  planTaskMessage({ act: 'task-patch', body, sender, isBoss, tasks, now: '2026-12-08T10:00:00Z' });

test('Boss notesAppend containing "awaiting Boss merge" on a todo card with prior startedAt sets no review', () => {
  const r = plan([card('todo', { startedAt: '2026-12-07T10:00:00Z' })], {
    id: 'a',
    notesAppend: '2326 done, awaiting Boss merge.',
  });
  assert.equal(r.ok, true);
  assert.equal(r.patch.review, undefined);
});

test('Boss assigning a todo card with notesAppend "awaiting Boss merge" sets no review and wakes its live assignee', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-2334-wake-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  const fresh = [];
  hive.setFreshStartHook((agentId, cardId) => fresh.push([agentId, cardId]));
  hive.setLiveAgentSource(() => ['w1']);
  hive.writeTasks([
    {
      id: 'c1',
      title: 'Card 1',
      status: 'todo',
      dependsOn: [],
      createdAt: '2026-12-07T10:00:00Z',
      startedAt: '2026-12-07T12:00:00Z',
      steps: [{ title: 'work', kind: 'code' }],
    },
  ]);

  const out = path.join(home, 'hive', 'agents', 'god-1', 'outbox');
  fs.writeFileSync(
    path.join(out, 'assign.json'),
    JSON.stringify({
      to: 'harness',
      act: 'task-patch',
      body: { id: 'c1', status: 'todo', assignee: 'w1', notesAppend: '2326 done, awaiting Boss merge.' },
    })
  );
  hive.routeOnce();

  const tasks = hive.tasks().tasks;
  const c1 = tasks.find((x) => x.id === 'c1');
  assert.equal(c1.review, undefined);
  assert.equal(isCardBlocked(c1, tasks), false);
  assert.deepEqual(
    openCards('w1', tasks).map((c) => c.id),
    ['c1']
  );
  assert.deepEqual(fresh, [['w1', 'c1']]);
});

test('worker done message to Boss still sets review.requestedAt', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-2334-done-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([
    {
      id: 'c1',
      title: 'Card 1',
      status: 'doing',
      assignee: 'w1',
      brief: 'done on branch',
      dependsOn: [],
      createdAt: '2026-12-07T10:00:00Z',
      steps: [{ title: 'work', kind: 'code' }],
    },
  ]);

  const out = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  fs.writeFileSync(
    path.join(out, 'done.json'),
    JSON.stringify({ to: 'boss', act: 'done', subject: 'c1 done', body: 'finished' })
  );
  hive.routeOnce();

  const tasks = hive.tasks().tasks;
  const c1 = tasks.find((x) => x.id === 'c1');
  assert.equal(typeof c1.review?.requestedAt, 'string');
  assert.ok(c1.review.requestedAt.length > 0);
  assert.equal(isCardBlocked(c1, tasks), true);
});
