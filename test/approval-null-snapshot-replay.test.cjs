'use strict';

// Card lon2q5: Lime's good on an ask posted before tokensAtAsk existed (no snapshot key) is final: it is recorded
// on the answer, and replayRecordedApprovals re-records the ones the old rule dropped (cards 2409, 2961, 2067).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-09T20:00:00Z';
const Q = '**Merge it? Token cost: higher.** Say good.';
const HIGHER = { net: 'higher', adds: 'a wake per ask', removes: 'nothing', payer: 'worker', reason: 'fewer failed polls' };
const ASKED = { q: Q, askedAt: NOW, askedBy: 'god-1', tokensAsk: true };

async function setup(t, over) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'null-snapshot-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW, tokens: HIGHER, ...over }]);
  return { hive, get: () => hive.tasks().tasks.find((x) => x.id === 'c') };
}

test('a good on a net higher ask with no snapshot key is recorded on the answer', async (t) => {
  const f = await setup(t, { humanQA: [ASKED] });
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => ({ ...x, humanQA: [{ ...ASKED, a: 'good', answeredAt: NOW }] })));
  const r = f.hive.routeHumanAnswer('c', Q, 'good');
  assert.match(f.get().tokens.limeApproval, /^Lime approved the merge ask/);
  assert.equal(r.boss && r.assignee === null, false, 'not the tokens-moved route');
});

test('a null snapshot on a net higher card is still moved: nothing is recorded', async (t) => {
  const f = await setup(t, { humanQA: [{ ...ASKED, a: 'good', answeredAt: NOW }], approveAction: { type: 'merge', repo: '/r', worktree: '/w', branch: 'b', target: 'lime/local', head: 'abc1234', q: Q, tokensAtAsk: null } });
  f.hive.routeHumanAnswer('c', Q, 'good');
  assert.equal(f.get().tokens.limeApproval, undefined);
});

test('replayRecordedApprovals records a dropped good once, and leaves a card with no good alone', async (t) => {
  const f = await setup(t, { humanQA: [{ ...ASKED, a: 'good', answeredAt: NOW }] });
  assert.deepEqual(f.hive.replayRecordedApprovals(), ['c']);
  assert.match(f.get().tokens.limeApproval, /^Lime approved the merge ask/);
  assert.deepEqual(f.hive.replayRecordedApprovals(), [], 'already recorded');
});

test('replayRecordedApprovals ignores an unanswered ask and a non-approve answer', async (t) => {
  const f = await setup(t, { humanQA: [ASKED] });
  assert.deepEqual(f.hive.replayRecordedApprovals(), []);
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => ({ ...x, humanQA: [{ ...ASKED, a: 'change the name first', answeredAt: NOW }] })));
  assert.deepEqual(f.hive.replayRecordedApprovals(), []);
  assert.equal(f.get().tokens.limeApproval, undefined);
});

test('replayRecordedApprovals records a good on a spent approveAction ask, unless its tokens moved', async (t) => {
  const action = { q: Q, branch: 'b', target: 'lime/local', repo: '/r', head: 'abc1234', tokensAtAsk: HIGHER };
  const f = await setup(t, { spentApproveAction: action, humanQA: [{ q: Q, askedAt: NOW, askedBy: 'god-1', a: 'good', answeredAt: NOW }] });
  assert.deepEqual(f.hive.replayRecordedApprovals(), ['c']);
  assert.equal(f.get().limeApproval.head, 'abc1234');
  const g = await setup(t, { spentApproveAction: { ...action, tokensAtAsk: { ...HIGHER, net: 'same' } }, humanQA: [{ ...ASKED, a: 'good', answeredAt: NOW }] });
  assert.deepEqual(g.hive.replayRecordedApprovals(), []);
  assert.equal(g.get().limeApproval, undefined);
});

test('replayRecordedApprovals skips a good on an ask whose tokens moved since it was posted', async (t) => {
  for (const tokensAtAsk of [null, { ...HIGHER, net: 'same' }]) {
    const f = await setup(t, {
      approvalRequired: true,
      approveAction: { q: Q, branch: 'b', target: 'lime/local', tokensAtAsk },
      humanQA: [{ ...ASKED, a: 'good', answeredAt: NOW }],
    });
    assert.deepEqual(f.hive.replayRecordedApprovals(), []);
    assert.equal(f.get().limeApproval, undefined);
    assert.equal(f.get().approvalHeldAt, undefined);
    assert.equal(f.get().tokens.limeApproval, undefined);
  }
});

test('replayRecordedApprovals restores approval for an answer to an option flagged approves', async (t) => {
  const f = await setup(t, { humanQA: [{ ...ASKED, approves: ['Take A'], a: 'Take A', answeredAt: NOW }] });
  assert.deepEqual(f.hive.replayRecordedApprovals(), ['c']);
  assert.match(f.get().tokens.limeApproval, /^Lime approved the merge ask/);
});
