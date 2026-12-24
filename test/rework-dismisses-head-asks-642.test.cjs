'use strict';

// Card 642: a rework retires the old head's harness merge and review-wait asks (supersededBy the rework), leaves
// Lime's own decision asks open, returns the card to todo, and a Yes on a retired ask routes nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const MERGE_Q = '**Card: approve the merge?**\n\nThe harness held it: net higher.\n\nAnswer yes to approve.\n\n<!-- costKey:aaaaaaaaaa -->';
const WAIT_Q = '**Card: send it to a reviewer?**\n\nWhy it needs you: not a plain yes or no.\n\nYes sends it.\n\n<!-- costKey:bbbbbbbbbb -->';
const LIME_Q = 'Which design do you prefer, A or B?';
const open = (c) => (c.humanQA ?? []).filter((e) => !e.a && !e.dismissedAt);

// A card shows one open ask (the ledger retires older ones on write), so each case holds a single open ask.
async function floor(t, qs) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-asks-642-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-05T00:00:00Z',
    humanQA: qs.map((q, i) => ({ q, askedAt: `2026-12-21T1${i}:00:00Z` }))
  }]);
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c');
  return { hive, card };
}

for (const [name, ask] of [['merge ask', MERGE_Q], ['review-wait ask', WAIT_Q]]) {
  test(`a Boss rework retires the open ${name} with supersededBy and a note; the card goes to todo`, async (t) => {
    const f = await floor(t, [ask]);
    const r = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', rework: { fixes: 'New design.', escalate: false } });
    assert.equal(r.ok, true, r.reason);
    const c = f.card();
    assert.deepEqual(open(c), []);
    assert.ok(c.humanQA[0].dismissedAt);
    assert.ok(c.humanQA[0].supersededBy, 'supersededBy names the rework');
    assert.ok(c.humanQA[0].note, 'a note says why');
    assert.equal(c.status, 'todo');
  });
}

test('a Boss rework leaves Lime\'s own decision ask open', async (t) => {
  const f = await floor(t, [LIME_Q]);
  const r = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', rework: { fixes: 'New design.', escalate: false } });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(open(f.card()).map((e) => e.q), [LIME_Q]);
});

test('a Yes on a retired ask routes no merge and no review; another reply reaches the Boss', async (t) => {
  const f = await floor(t, [MERGE_Q]);
  f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', rework: { fixes: 'New design.', escalate: false } });
  // Re-seed the old head's merge action, as a replayed or legacy card carries it, with the ask retired.
  const cur = f.card();
  f.hive.writeTasks([{ ...cur, status: 'blocked', approveAction: { type: 'merge', repo: '/r', worktree: '/w', branch: 'b', target: 'lime/local', head: 'abc1234', q: MERGE_Q, tokensAtAsk: null } }]);
  let merged = 0;
  f.hive.mergeApprovedCard = () => { merged += 1; };
  const yes = f.hive.routeHumanAnswer('c', MERGE_Q, 'yes');
  assert.equal(merged, 0);
  assert.deepEqual(yes, { assignee: null, boss: false });
  const other = f.hive.routeHumanAnswer('c', MERGE_Q, 'no, do X instead');
  assert.equal(merged, 0);
  assert.equal(other.boss, true);
});

test('an approval with a change request on a retired ask is mailed to the Boss', async (t) => {
  for (const reply of ['looks good but fix the title', 'approved, but rename the button']) {
    const f = await floor(t, [MERGE_Q]);
    const r = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', rework: { fixes: 'New design.', escalate: false } });
    assert.equal(r.ok, true, r.reason);
    assert.ok(f.card().humanQA[0].supersededBy, 'the ask is retired');
    assert.deepEqual(f.hive.routeHumanAnswer('c', MERGE_Q, reply), { assignee: null, boss: true }, reply);
    assert.ok(f.hive.inbox('god-1').some((m) => String(m.body).includes(reply)), 'the Boss has the reply in its inbox');
  }
});

test('a rework of a card whose merge ask carries approveAction stamps supersededBy and the note; a Yes routes nothing', async (t) => {
  const f = await floor(t, [MERGE_Q]);
  f.hive.writeTasks([{ ...f.card(), approveAction: { type: 'merge', repo: '/r', worktree: '/w', branch: 'b', target: 'lime/local', head: 'abc1234', q: MERGE_Q, tokensAtAsk: null } }]);
  const r = f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', rework: { fixes: 'New design.', escalate: false } });
  assert.equal(r.ok, true, r.reason);
  const c = f.card();
  assert.ok(c.humanQA[0].supersededBy, 'supersededBy names the rework');
  assert.ok(c.humanQA[0].note, 'a note says why');
  assert.equal(c.approveAction, undefined);
  let merged = 0;
  f.hive.mergeApprovedCard = () => { merged += 1; };
  assert.deepEqual(f.hive.routeHumanAnswer('c', MERGE_Q, 'yes'), { assignee: null, boss: false });
  assert.equal(merged, 0);
});
