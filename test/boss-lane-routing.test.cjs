'use strict';

// Boss split (2026-12-15): with Pichu seated, Boss mail is routed per lane, and Pichu cannot close a card.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { PICHU_ID } = loadTs('src/shared/bossLane.ts');

async function floor(t, seat = true) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-boss-lane-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  hive.standingDispatcher = seat;
  await hive.ensureAgent({ id: 'god-1', name: 'Pikachu', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'jim-1', name: 'Jim', provider: 'claude', cwd: home });
  return { home, hive };
}

test('the boot seats Pichu as a dormant dispatcher entry with an inbox', async (t) => {
  const { hive } = await floor(t);
  const p = hive.registry().agents[PICHU_ID];
  assert.equal(p?.isDispatcher, true);
  assert.match(p.role, /dispatcher/);
  assert.equal(hive.dispatcherId(), PICHU_ID);
});

test('a hive built without the boot flag keeps one Boss', async (t) => {
  const { hive } = await floor(t, false);
  assert.equal(hive.registry().agents[PICHU_ID], undefined);
  hive.send({ to: 'boss', act: 'request', bossKind: 'standup', subject: 'Ops standup', body: 'x' }, 'scheduler');
  assert.equal(hive.inbox('god-1').length, 1);
});

test('routine Camp mail reaches Pichu and decision mail reaches Pikachu', async (t) => {
  const { hive } = await floor(t);
  hive.send({ to: 'boss', act: 'request', bossKind: 'standup', subject: 'Ops standup', body: 'x' }, 'scheduler');
  hive.send({ to: 'boss', act: 'inform', subject: 'something nobody typed', body: 'x' }, 'harness');
  hive.send({ to: 'boss', act: 'inform', subject: 'HUMAN ANSWER on task "ASK ME: x"', body: 'yes' }, 'human');
  hive.send({ to: 'boss', act: 'request', subject: 'which card next?', body: 'x' }, 'jim-1');
  hive.send({ to: 'boss', act: 'request', subject: 'close 4500-12?', body: 'x' }, PICHU_ID);
  assert.deepEqual(hive.inbox(PICHU_ID).map((m) => m.subject).sort(), ['Ops standup', 'something nobody typed']);
  assert.deepEqual(hive.inbox('god-1').map((m) => m.subject).sort(), ['HUMAN ANSWER on task "ASK ME: x"', 'close 4500-12?', 'which card next?']);
});

test('with Pichu archived every Boss mail falls back to Pikachu', async (t) => {
  const { home, hive } = await floor(t);
  const regPath = path.join(home, 'hive', 'registry.json');
  const file = fs.existsSync(regPath) ? regPath : path.join(hive.root(), 'registry.json');
  const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
  reg.agents[PICHU_ID].archived = true;
  fs.writeFileSync(file, JSON.stringify(reg));
  hive.send({ to: 'boss', act: 'request', bossKind: 'standup', subject: 'Ops standup', body: 'x' }, 'scheduler');
  assert.equal(hive.inbox('god-1').length, 1);
});

test('Pichu patches a card it does not own but cannot close one or create one', async (t) => {
  const { hive } = await floor(t);
  hive.writeTasks([{ id: 'c1', title: 'C1', assignee: 'jim-1', status: 'todo', dependsOn: [], priority: 'low', createdAt: '2026-12-15T07:00:00.000Z' }]);
  const root = path.join(hive.root());
  const send = (msg) => { fs.writeFileSync(path.join(root, 'agents', PICHU_ID, 'outbox', Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg), 'utf8'); return hive.routeOnce(); };
  const card = () => hive.tasks().tasks.find((c) => c.id === 'c1');
  send({ to: 'harness', act: 'task-patch', body: { id: 'c1', priority: 'high' } });
  assert.equal(card().priority, 'high', 'a routine patch lands');
  send({ to: 'harness', act: 'task-patch', body: { id: 'c1', status: 'done' } });
  assert.notEqual(card().status, 'done', 'a close is refused');
  send({ to: 'harness', act: 'task-create', body: { title: 'new', assignee: 'jim-1' } });
  assert.equal(hive.tasks().tasks.length, 1, 'a create is refused');
});
