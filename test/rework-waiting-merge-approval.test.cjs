'use strict';

// A handed-off pool card that waits on Lime's merge approval (approveAction, reviewPassed, an open harness ask):
// a Boss rework is accepted in one call, and a manual assignment is refused whole or holds.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');

const T0 = '2026-12-22T10:00:00.000Z';
const HEAD = '9bf95ba76db6f1f795e164778cffb0a443ff0f46';
const MERGE_Q = '**Card: approve the merge?**\n\nThe harness held it: net higher.\n\nAnswer yes to approve.\n\n<!-- costKey:aaaaaaaaaa -->';
const WHERE = { repo: '/nonexistent/repo', worktree: '/nonexistent/wt', branch: 'w1/c', target: 'lime/local', head: HEAD };
const FREE = { id: 'w3', dormant: false, live: true, idle: true, restorable: true, kinds: ['code'], projects: ['PokeCamp'] };

async function floor(t, over = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-approval-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([{
    id: 'c', title: 'Card', status: 'blocked', project: 'PokeCamp', kind: 'code', assignment: 'pool', assignee: '', releasedBy: 'w1',
    handedOff: { at: T0, by: 'w1' }, dependsOn: [], createdAt: T0, updatedAt: T0, brief: 'Fix on w1/c.',
    approveAction: { type: 'merge', ...WHERE, q: MERGE_Q, askedAt: T0, tokensAtAsk: null },
    reviewPassed: { ...WHERE, by: 'rev', at: T0 },
    humanQA: [{ q: MERGE_Q, askedAt: T0 }], ...over
  }]);
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const patch = (body) => hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', ...body });
  const claim = () => planPoolClaim(hive.tasks().tasks, { workers: [FREE] })?.assignee;
  return { card, patch, claim };
}

for (const status of ['blocked', 'todo']) {
  test(`a Boss rework of a ${status} card waiting on the merge approval goes back to the pool in one call`, async (t) => {
    const f = await floor(t, { status });
    const r = f.patch({ rework: { fixes: 'Rename the helper.', escalate: false } });
    assert.equal(r.ok, true, r.reason);
    const c = f.card();
    assert.equal(c.status, 'todo');
    assert.equal(c.assignment, 'pool');
    assert.equal(c.assignee, '');
    assert.equal(c.preferredAssignee, 'w1', 'its author is preferred');
    assert.equal(c.approveAction, undefined);
    assert.equal(c.reviewPassed, undefined);
    assert.equal(c.handedOff, undefined);
    assert.ok(c.humanQA[0].dismissedAt, 'the merge ask is retired');
    assert.ok(c.humanQA[0].supersededBy, 'and names the send-back');
    assert.match(c.brief, /Rename the helper/);
    assert.equal(f.claim(), 'w3', 'the pool can claim it');
  });
}

test('a rework retires a merge ask that carries no harness marker', async (t) => {
  const q = 'Merge w1/c into lime/local?';
  const f = await floor(t, { approveAction: { type: 'merge', ...WHERE, q, askedAt: T0, tokensAtAsk: null }, humanQA: [{ q, askedAt: T0 }] });
  const r = f.patch({ rework: { fixes: 'Rename the helper.', escalate: false } });
  assert.equal(r.ok, true, r.reason);
  assert.ok(f.card().humanQA[0].dismissedAt);
});

test('a manual assignment that leaves the merge approval waiting is refused and changes nothing', async (t) => {
  const f = await floor(t);
  const before = JSON.parse(JSON.stringify(f.card()));
  const r = f.patch({ assignment: 'manual', assignee: 'w2', notesAppend: 'over to w2' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /would not be kept/);
  assert.match(r.reason, /send it back/);
  assert.deepEqual(JSON.parse(JSON.stringify(f.card())), before, 'author, branch and notes are untouched');
});

test('the way out the refusal names holds: status todo with the assignee ends the wait and retires the ask', async (t) => {
  const f = await floor(t);
  const r = f.patch({ assignment: 'manual', assignee: 'w2', status: 'todo' });
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.card().approveAction, undefined);
  assert.ok(f.card().humanQA[0].dismissedAt);
  const next = f.patch({ notesAppend: 'a later edit' });
  assert.equal(next.ok, true, next.reason);
  assert.equal(f.card().assignee, 'w2');
  assert.equal(f.card().assignment, 'manual');
});
