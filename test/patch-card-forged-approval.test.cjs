'use strict';

// Merge-review follow-up 5e48f44e8#3: patch_card and the task-patch planner treat tokens.limeApproval the same way.
// The tool strips the field and says so; a Boss echoing an approved card's tokens is not refused.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { patchCard } = loadTs('src/main/campTools.ts');

const NOW = '2026-12-05T10:00:00Z';
const SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'no change' };
const HIGHER = { ...SAME, net: 'higher', adds: 'one wake' };
const APPROVAL = 'Lime approved the merge ask on 2026-12-05: good';
const card = (over = {}) => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', dependsOn: [], createdAt: NOW, ...over });

function hiveRoot(t, tasks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-forged-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }));
  const out = path.join(root, 'out');
  fs.mkdirSync(out);
  return { root, out };
}

test('patch_card strips a forged limeApproval, goes ahead, and says it dropped the field', (t) => {
  const a = hiveRoot(t, [card({ tokens: SAME })]);
  const r = patchCard({ hiveRoot: a.root, id: 'c1', status: 'blocked', tokens: { ...SAME, limeApproval: 'forged' }, outboxDir: a.out });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.patchPayload.body.tokens.limeApproval, undefined);
  assert.match(r.notice, /limeApproval/);
  assert.match(r.notice, /dropped/);
});

test('patch_card sends no notice when the tokens carry no approval', (t) => {
  const a = hiveRoot(t, [card({ tokens: SAME })]);
  const r = patchCard({ hiveRoot: a.root, id: 'c1', status: 'blocked', tokens: SAME, outboxDir: a.out });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.notice, undefined);
});

test('a Boss echoing an approved card\'s tokens with limeApproval is not refused by patch_card', (t) => {
  const approved = card({ tokens: { ...HIGHER, limeApproval: APPROVAL } });
  const a = hiveRoot(t, [approved]);
  const r = patchCard({ hiveRoot: a.root, id: 'c1', status: 'blocked', tokens: { ...HIGHER, limeApproval: APPROVAL }, outboxDir: a.out });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.patchPayload.body.tokens.limeApproval, undefined, 'the echoed field is stripped before the outbox');
});

test('a close that echoes a forged approval is judged on the net, not on limeApproval', (t) => {
  const a = hiveRoot(t, [card({ tokens: HIGHER })]);
  const r = patchCard({ hiveRoot: a.root, id: 'c1', status: 'done', tokens: { ...HIGHER, limeApproval: 'forged' }, outboxDir: a.out });
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.error, /tokens\.limeApproval/, 'the forged field is not what refuses it');
  assert.match(r.error, /tokens\.net is higher/);
});

test('the planner and patch_card drop the same forged field and keep the card\'s own approval', () => {
  const approved = card({ tokens: { ...HIGHER, limeApproval: APPROVAL } });
  const body = { id: 'c1', tokens: { ...HIGHER, limeApproval: 'forged' } };
  const planned = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: [approved], now: NOW, body });
  assert.equal(planned.ok, true, planned.reason);
  assert.equal(planned.patch.tokens.limeApproval, APPROVAL, 'the card keeps its own approval');
});
