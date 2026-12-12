'use strict';

// Follow-ups to card task-20261207142701-2231: a worker's paperwork patch re-closes a merged card only on its
// final step, and a merge that leaves the paperwork missing mails the worker once (deduped by closeHeld).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const HEAD = 'f'.repeat(40);
const TOKENS = { net: 'lower', adds: 'none', removes: 'a Boss close turn', payer: 'boss', reason: 'no close turn' };
const READY = { branch: 'w1/x', worktree: '/tmp/w', head: HEAD, then: 'implement', uncovered: [], declaredAt: '2026-12-07T10:00:00.000Z' };
const TWO_STEPS = [{ title: 'tests', kind: 'code' }, { title: 'code', kind: 'code' }];
const card = (extra = {}) => ({ id: 'c1', title: 'c1', status: 'doing', assignee: 'w1', dependsOn: [], project: 'PokeCamp', kind: 'code', steps: [{ title: 'work', kind: 'code' }], merges: [{ sha: HEAD, repo: '/r', target: 'lime/local' }], ...extra });
const merged = { repo: '/r', branch: 'w1/x', head: HEAD, target: 'lime/local', cardId: 'c1' };

async function hiveWith(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-close-followups-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(cards.map((x) => ({ createdAt: '2026-12-07T00:00:00Z', ...x })));
  hive.reviewFindingIdsOf = () => [];
  const sent = [];
  hive.send = (m) => { sent.push(m); };
  const patch = (body) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', `p${Math.random()}.json`), JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'c1', ...body } }), 'utf8');
    hive.routeOnce();
  };
  return { hive, sent, patch, read: () => hive.tasks().tasks.find((x) => x.id === 'c1') };
}

test('a tokens patch on a card merged on its tests step does not close it or mail the worker', async (t) => {
  const { sent, patch, read } = await hiveWith(t, [card({ steps: TWO_STEPS, coverage: [{ step: 1, evidence: 'a' }, { step: 2, evidence: 'b' }] })]);
  patch({ tokens: TOKENS });
  assert.equal(read().status, 'doing');
  assert.equal(sent.filter((m) => m.to === 'w1').length, 0);
});

test('the same patch once the card is on its final step closes it', async (t) => {
  const { patch, read } = await hiveWith(t, [card({ steps: TWO_STEPS, testsReady: READY, coverage: [{ step: 1, evidence: 'a' }, { step: 2, evidence: 'b' }] })]);
  patch({ tokens: TOKENS });
  assert.equal(read().status, 'done');
});

test('a merge on the final step with the coverage missing mails the worker once', async (t) => {
  const { hive, sent, read } = await hiveWith(t, [card({ tokens: TOKENS })]);
  hive.recordAutoMergeSuccess('w1', 'god', merged, false);
  assert.equal(read().status, 'doing');
  assert.deepEqual(sent.filter((m) => m.to === 'w1').map((m) => m.subject), ['c1 is merged but not closed']);
  assert.match(sent.find((m) => m.to === 'w1').body, /coverage/);
  hive.closeAfterMerge('w1', read(), true, true);
  assert.equal(sent.filter((m) => m.to === 'w1').length, 1, 'the patch path repeats the same reason silently');
});

test('a merge that leaves the card mid-work does not mail the worker for paperwork', async (t) => {
  const { hive, sent } = await hiveWith(t, [card({ steps: TWO_STEPS, tokens: TOKENS })]);
  hive.recordAutoMergeSuccess('w1', 'god', merged, false);
  assert.equal(sent.filter((m) => m.to === 'w1').length, 0);
});

test('the merge-time refusal is kept on the card as closeHeld, and a coverage patch through the outbox closes the card and clears it', async (t) => {
  const { hive, sent, patch, read } = await hiveWith(t, [card({ tokens: TOKENS })]);
  hive.recordAutoMergeSuccess('w1', 'god', merged, false);
  assert.match(read().closeHeld, /coverage/);
  patch({ coverage: [{ step: 1, evidence: 'abc1234 test t1' }] });
  assert.equal(read().status, 'done');
  assert.equal(read().closeHeld, undefined);
  assert.equal(sent.filter((m) => m.to === 'w1').length, 1, 'only the merge-time mail');
});

test('a close that moves to a Lime hold clears closeHeld, so the same worker reason is mailed again after the hold lifts', async (t) => {
  const { hive, sent, patch, read } = await hiveWith(t, [card({ tokens: TOKENS })]);
  hive.recordAutoMergeSuccess('w1', 'god', merged, false);
  hive.patchTask('c1', { approvalRequired: true });
  patch({ tokens: TOKENS });
  assert.equal(read().closeHeld, undefined, 'a Lime verdict clears the held worker reason');
  hive.patchTask('c1', { approvalRequired: false });
  patch({ tokens: TOKENS });
  assert.deepEqual(sent.filter((m) => m.to === 'w1').map((m) => m.subject), ['c1 is merged but not closed', 'c1 is merged but not closed']);
});

test('a close that moves to the Boss clears closeHeld', async (t) => {
  const { hive, patch, read } = await hiveWith(t, [card({ tokens: TOKENS })]);
  hive.recordAutoMergeSuccess('w1', 'god', merged, false);
  assert.match(read().closeHeld, /coverage/);
  hive.reviewFindingIdsOf = () => ['abc#1'];
  patch({ tokens: TOKENS });
  assert.equal(read().status, 'doing');
  assert.equal(read().closeHeld, undefined, 'a Boss verdict clears the held worker reason');
});
