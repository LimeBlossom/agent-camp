'use strict';

// Card task-20261207043653-2181 (from card 2073): Lime's Yes on a net-higher ask records tokens.limeApproval and,
// in the same write, clears the approvalRequired the net-higher hold set, so the close goes through on that answer.
// A close still refused "approval pending" names the hold that is set, so the Boss never re-asks for an approval Lime gave.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-06T20:00:00Z';
const Q = '**Keep the Unity-wait change? It adds 178 characters.**';
const HIGHER = { net: 'higher', adds: 'a wake per ask', removes: 'nothing', payer: 'worker', reason: 'fewer failed polls' };
const SAME = { ...HIGHER, net: 'same' };
const HELD = { approvalRequired: true, netHigherHeld: true };

function setup(t, over) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yes-clears-hold-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  return hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true })
    .then(() => hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home }))
    .then(() => {
      hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW, tokens: HIGHER, ...over }]);
      const get = () => hive.tasks().tasks.find((x) => x.id === 'c');
      const answer = (a, q = Q) => {
        hive.writeTasks(hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
          ...x, humanQA: x.humanQA.map((e) => (e.q === q && !e.a ? { ...e, a, answeredAt: new Date().toISOString() } : e))
        }));
        return hive.routeHumanAnswer('c', q, a);
      };
      const close = () => hive.previewTaskMessage('god-1', 'task-patch', { id: 'c', status: 'done' });
      return { hive, get, answer, close };
    });
}

test('Yes on a yes_no net-higher ask records limeApproval and clears the net-higher approvalRequired in one write', async (t) => {
  const f = await setup(t, { ...HELD, humanQA: [{ q: Q, askedAt: NOW, askedBy: 'god-1', answers: 'yes_no', tokensAsk: true }] });
  f.answer('Yes');
  const c = f.get();
  assert.match(c.tokens.limeApproval, /^Lime approved/);
  assert.notEqual(c.approvalRequired, true, 'the net-higher hold ends with Lime\'s Yes');
  const r = f.close();
  assert.doesNotMatch(r.reason ?? '', /approval pending/, 'the close is not held for an approval Lime gave');
});

test('a Boss close that stamps an earlier Yes clears the net-higher approvalRequired in the same patch', () => {
  const c = { id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW, ...HELD,
    humanQA: [{ q: Q, askedAt: NOW, askedBy: 'god', answers: 'yes_no', tokensAsk: true, a: 'Yes', answeredAt: NOW }] };
  const p = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: [c], now: NOW, body: { id: 'c1', status: 'done', tokens: HIGHER } });
  assert.equal(p.ok, true, p.reason);
  assert.match(p.patch.tokens.limeApproval, /Lime answered Yes/);
  assert.equal(p.patch.approvalRequired, false);
});

test('an approvalRequired the Boss set by hand (no net-higher hold) stays set on a Yes', async (t) => {
  const f = await setup(t, { approvalRequired: true, humanQA: [{ q: Q, askedAt: NOW, askedBy: 'god-1', answers: 'yes_no', tokensAsk: true }] });
  f.answer('Yes');
  assert.equal(f.get().approvalRequired, true);
});

test('a No leaves the net-higher hold set', async (t) => {
  const f = await setup(t, { ...HELD, humanQA: [{ q: Q, askedAt: NOW, askedBy: 'god-1', answers: 'yes_no', tokensAsk: true }] });
  f.answer('No');
  assert.equal(f.get().approvalRequired, true);
  assert.equal(f.get().tokens.limeApproval, undefined);
});

test('an approval-pending close refusal names the net-higher approvalRequired hold', async (t) => {
  // tokens same: the harness can hold a card net-higher on measured prompt growth whatever its Token cost says.
  const f = await setup(t, { ...HELD, tokens: SAME });
  const r = f.close();
  assert.equal(r.ok, false);
  assert.match(r.reason, /approval pending/);
  assert.match(r.reason, /approvalRequired/);
  assert.match(r.reason, /net-higher/);
});

test('an approval-pending close refusal names an open ask', async (t) => {
  const f = await setup(t, { humanQA: [{ q: Q, askedAt: NOW, askedBy: 'god-1', answers: 'yes_no' }], tokens: SAME });
  const r = f.close();
  assert.equal(r.ok, false);
  assert.match(r.reason, /open ask/);
});

test('an approval-pending close refusal names kind visual-judgment', async (t) => {
  const f = await setup(t, { kind: 'visual-judgment', tokens: SAME });
  const r = f.close();
  assert.equal(r.ok, false);
  assert.match(r.reason, /visual-judgment/);
});

test('a hold left set after Lime approved says so and does not tell the Boss to ask again', async (t) => {
  const f = await setup(t, { approvalRequired: true, tokens: { ...HIGHER, limeApproval: 'Lime approved the merge ask on 2026-12-06: Yes' } });
  const r = f.close();
  assert.equal(r.ok, false);
  assert.match(r.reason, /already approved/);
  assert.doesNotMatch(r.reason, /Ask Lime/);
});
