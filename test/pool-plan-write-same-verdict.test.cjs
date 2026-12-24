'use strict';

// Card task-20261222002632-628: the write ran the pool check with fewer inputs than the plan, so it refused
// what the plan had allowed and reported "the ledger changed under the edit".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-21T00:00:00Z';
const card = (extra = {}) => ({
  id: 'c', title: 'C', status: 'todo', dependsOn: [], priority: 'medium', createdAt: NOW, project: 'PokeCamp', kind: 'code',
  assignee: 'w1', ...extra
});
const STARTED = { result: 'did half', sendBacks: 2, startedAt: NOW };

async function floor(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-verdict-'));
  t.after(() => rmTree(home));
  const h = new HiveManager(() => home);
  await h.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await h.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  h.setLiveAgentSource(() => []);
  h.setPoolOwnerSettled(() => 'it is still running');
  h.writeTasks(cards);
  const read = () => h.cardRecord('c');
  const toPool = (sender = 'god-1') => h.applyTaskMessage(sender, 'task-patch', { id: 'c', assignment: 'pool' }, true);
  return { h, home, read, toPool };
}

const released = (f, r) => {
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.read().assignment, 'pool');
  assert.ok(!f.read().assignee);
};

for (const [name, setup, extra] of [
  ['a switched-off owner', (h) => h.setAgentOff((id) => id === 'w1'), { assignment: 'pool', ...STARTED }],
  ['an archived owner', () => {}, { assignment: 'pool', assignee: 'gone', ...STARTED }],
  ['a live owner of a manual code card', () => {}, STARTED],
  ['a quota-blocked owner of a doing card', (h) => h.setOwnerQuotaBlocked((id) => id === 'w1'), { assignment: 'pool', status: 'doing', ...STARTED }]
]) {
  test(`a Boss pool edit applies with ${name}`, async (t) => {
    const f = await floor(t, [card(extra)]);
    setup(f.h);
    released(f, f.toPool());
  });
}

// The reported edits came from the dispatcher, who is Boss-lane without being the Boss.
test('a dispatcher pool edit applies with an archived owner', async (t) => {
  const f = await floor(t, [card({ assignment: 'pool', assignee: 'gone', ...STARTED })]);
  await f.h.ensureAgent({ id: 'd1', name: 'Pichu', provider: 'claude', cwd: f.home, isDispatcher: true });
  released(f, f.toPool('d1'));
});

test('a refusal only the write makes carries its own reason', async (t) => {
  const f = await floor(t, [card({ assignment: 'pool' })]);
  f.h.writeTasks = () => false;
  const r = f.toPool();
  assert.equal(r.ok, false);
  assert.match(r.reason, /tasks\.json could not be written/);
});

test('a card that left the ledger between the plan and the write still says the ledger changed', async (t) => {
  const f = await floor(t, [card({ assignment: 'pool' })]);
  const write = f.h.patchTask.bind(f.h);
  f.h.patchTask = (...a) => {
    fs.writeFileSync(path.join(f.home, 'hive', 'tasks.json'), JSON.stringify({ tasks: [] }));
    return write(...a);
  };
  const r = f.toPool();
  assert.equal(r.ok, false);
  assert.match(r.reason, /ledger changed under the edit/);
});

for (const [name, extra, setup, expected] of [
  ['a pool rule', { netAllow: 'x' }, () => {}, /need manual assignment/],
  ['a Unity run in flight', { unityBroker: { state: 'queued' } }, (h) => h.setPoolBrokerRunSource(() => true), /Unity run .* still in flight/],
  ['a failed write', {}, (h) => { h.writeTasks = () => false; }, /tasks\.json could not be written/]
]) {
  test(`a rework whose re-queue is refused by ${name} says so`, async (t) => {
    const f = await floor(t, [card({ assignment: 'pool', ...extra })]);
    setup(f.h);
    const r = f.h.applyRework('god-1', { id: 'rw', from: 'god-1', to: 'w1', act: 'request', subject: 'Rework c', body: 'fix it', rework: 'c', escalate: false, timestamp: NOW });
    assert.equal(r.ok, false);
    assert.match(r.reason, expected);
    assert.equal(f.read().assignee, 'w1');
  });
}

test('addTask says why it refused', async (t) => {
  const f = await floor(t, [card()]);
  const reasons = [];
  assert.equal(f.h.addTask(card({ id: 'n', assignment: 'pool', preferredAssignee: 'nobody' }), (w) => reasons.push(w)), false);
  assert.equal(f.h.addTask(card(), (w) => reasons.push(w)), false);
  assert.match(reasons[0], /preferredAssignee must name a known worker/);
  assert.match(reasons[1], /already exists/);
});

test('nothing outside the pool module calls the pool check with its own inputs', () => {
  const dir = path.join(__dirname, '..', 'src');
  const callers = fs.readdirSync(dir, { recursive: true })
    .filter((f) => /\.tsx?$/.test(f) && path.basename(f) !== 'taskPatchPool.ts')
    .filter((f) => /\bnormalizePoolEdit\(/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
  assert.deepEqual(callers, []);
});
