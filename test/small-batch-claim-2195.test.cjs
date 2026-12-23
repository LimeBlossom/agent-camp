'use strict';
// Card task-20261207064927-2195: lane on create and the batch close. Card 2478 drops the batch claim:
// a small card is claimed alone and gets its own fresh session, like every card.
const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { createCard } = loadTs('src/main/campTools.ts');
const { renderTaskView } = loadTs('src/main/taskViews.ts');

const NOW = Date.parse('2026-12-07T08:00:00Z');
const small = (id, extra = {}) => ({ id, title: id, status: 'todo', dependsOn: [], priority: 'high', createdAt: new Date(NOW - 60_000).toISOString(), project: 'PokeCamp', ...HARM, assignment: 'pool', kind: 'code', lane: 'small', tokens: { net: 'same', adds: 'none', removes: 'a session', payer: 'worker', reason: 'small' }, ...extra });
const worker = (id) => ({ id, dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: ['PokeCamp'] });
const pilot = (workers) => ({ workers, nowMs: NOW });

function ledger(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-small-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  assert.equal(hive.writeTasks(cards), true);
  const file = path.join(home, 'hive', 'tasks.json');
  return { hive, home, read: () => JSON.parse(fs.readFileSync(file, 'utf8')).tasks };
}

test('one pool pass with 3 small cards claims one card; the next worker claims the next one', (t) => {
  const { hive, read } = ledger(t, [small('a'), small('b'), small('c')]);
  const state = pilot([worker('ada'), worker('bea')]);
  const planned = planPoolClaim(read(), state);
  assert.equal(planned.assignee, 'ada');
  assert.equal(hive.claimPoolTask(planned.card, planned.assignee, state), true);
  const claimed = read();
  assert.deepEqual(claimed.map((c) => c.assignee), ['ada', undefined, undefined], 'one card per claim');
  assert.ok(claimed[0].claimId);
  assert.equal(claimed[1].claimId, undefined);
  const next = planPoolClaim(claimed, state);
  assert.equal(next.card.id, 'b', 'the second worker claims the next small card');
  assert.deepEqual(next.batch.map((c) => c.id), ['b']);
});

test('the session start lists only the claimed small card, with no batch rule to continue in the same session', (t) => {
  const { hive, read } = ledger(t, [small('a'), small('b'), small('c')]);
  const state = pilot([worker('ada')]);
  const planned = planPoolClaim(read(), state);
  hive.claimPoolTask(planned.card, 'ada', state);
  const view = renderTaskView({ tasks: read(), agentId: 'ada', isBoss: false, tasksPath: '/t', nowMs: NOW });
  assert.match(view, /`a` todo/);
  for (const id of ['b', 'c']) assert.doesNotMatch(view, new RegExp('`' + id + '` todo'));
  assert.doesNotMatch(view, /ONE commit per card/);
});

test('lane small is accepted and kept by task-create and by create_card; a bad lane is refused', (t) => {
  const made = planTaskMessage({ act: 'task-create', body: { title: 'x', project: 'PokeCamp', ...HARM, assignment: 'pool', kind: 'code', lane: 'small' }, tasks: [], sender: 'god', isBoss: true, now: '2026-12-07T08:00:00Z', knownAgentIds: new Set(['god']), bossId: 'god' });
  assert.equal(made.ok, true, made.reason);
  assert.equal(made.card.lane, 'small');
  const bad = planTaskMessage({ act: 'task-create', body: { title: 'x', project: 'PokeCamp', ...HARM, assignment: 'pool', kind: 'code', lane: 'huge' }, tasks: [], sender: 'god', isBoss: true, now: '2026-12-07T08:00:00Z', knownAgentIds: new Set(['god']), bossId: 'god' });
  assert.equal(bad.ok, false);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-lane-'));
  t.after(() => rmTree(root));
  const res = createCard({ hiveRoot: root, outboxDir: path.join(root, 'outbox'), title: 'x', project: 'PokeCamp', ...HARM, assignment: 'pool', lane: 'small' });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.createPayload.body.lane, 'small');
  assert.equal(createCard({ hiveRoot: root, outboxDir: path.join(root, 'outbox'), title: 'x', project: 'PokeCamp', ...HARM, assignment: 'pool', lane: 'huge' }).ok, false);
});

test('a small claim is one card, and skips a card with an unknown need', (t) => {
  const { read } = ledger(t, [small('a'), small('b'), small('c')]);
  const one = planPoolClaim(read(), pilot([worker('ada')]));
  assert.deepEqual(one.batch.map((c) => c.id), ['a'], 'no batch');
  const odd = ledger(t, [small('a', { needs: ['teleport'] }), small('b')]);
  assert.deepEqual(planPoolClaim(odd.read(), pilot([worker('ada')])).batch.map((c) => c.id), ['b']);
});
