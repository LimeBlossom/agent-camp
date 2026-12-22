'use strict';
// Card task-20261216133941-795: a worker's done the harness already took over wakes neither god nor pichu.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { doneHandledByHarness } = loadTs('src/shared/bossLane.ts');

const TOKENS = { net: 'lower', adds: 'none', removes: 'a Boss close turn', payer: 'boss', reason: 'no close turn' };
const card = (extra = {}) => ({ id: 'c1', title: 'c1', status: 'doing', assignee: 'w1', dependsOn: [], project: 'PokeCamp', kind: 'code', steps: [{ title: 'work', kind: 'code' }], tokens: TOKENS, createdAt: '2026-12-16T00:00:00Z', ...extra });
const handedOff = () => card({ review: { by: 'reviewer-1', cause: 'done-auto-block', requestedAt: '2026-12-16T00:00:00Z' } });

async function floor(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-handled-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks(cards);
  return hive;
}

test('a done on a handed-off card reaches nobody and logs done-handled-by-harness', async (t) => {
  const hive = await floor(t, [handedOff()]);
  hive.send({ to: 'boss', act: 'done', cardId: 'c1', subject: 'c1 done', body: 'finished the work' }, 'w1');
  assert.equal(hive.inbox('god').length, 0);
  const rows = hive.logTail(200);
  assert.ok(rows.some((e) => e.kind === 'done-handled-by-harness' && e.cardId === 'c1'));
  assert.deepEqual(rows.find((e) => e.kind === 'message' && e.subject === 'c1 done').delivered, []);
});

test('a done with needsBossDecision still reaches god', async (t) => {
  const hive = await floor(t, [handedOff()]);
  hive.send({ to: 'boss', act: 'done', cardId: 'c1', subject: 'c1 done', body: 'which?', needsBossDecision: { q: 'merge it?' } }, 'w1');
  assert.equal(hive.inbox('god').length, 1);
});

test('a done on a card the harness did not take over still reaches god', async (t) => {
  const hive = await floor(t, [card()]);
  hive.send({ to: 'boss', act: 'done', cardId: 'c1', subject: 'c1 done', body: 'finished' }, 'w1');
  assert.equal(hive.inbox('god').length, 1);
});

test('a handed-off done leaves its summary in the card notes', async (t) => {
  const hive = await floor(t, [handedOff()]);
  hive.send({ to: 'boss', act: 'done', cardId: 'c1', subject: 'c1 done', body: 'finished the work' }, 'w1');
  const notes = String(hive.tasks().tasks.find((c) => c.id === 'c1').notes ?? '');
  assert.match(notes, /done from w1 \(handled by harness, no wake\): finished the work/);
});

// One case per exclusion: removing any guard in doneHandledByHarness / doneTakenOverByHarness fails a test.
const reachesGod = async (t, cards, msg, setup) => {
  const hive = await floor(t, cards);
  if (setup) setup(hive);
  hive.send({ to: 'boss', act: 'done', cardId: 'c1', subject: 'c1 done', body: 'finished', ...msg }, 'w1');
  assert.equal(hive.inbox('god').length, 1);
  assert.equal(hive.logTail(200).some((e) => e.kind === 'done-handled-by-harness'), false);
};

test('a held approval merge still sends the done to god', async (t) => {
  await reachesGod(t, [handedOff()], {}, (hive) => { hive.lastApprovalHeld = true; });
});

test('a partial done on a handed-off card still reaches god', async (t) => {
  await reachesGod(t, [handedOff()], { partial: true });
});

test('doneHandledByHarness refuses a done card and a card with no wait', () => {
  const msg = { act: 'done', cardId: 'c1' };
  const c = { status: 'doing', review: { cause: 'done-auto-block' } };
  assert.equal(doneHandledByHarness(msg, c, 1), true);
  assert.equal(doneHandledByHarness(msg, { ...c, status: 'done' }, 1), false);
  assert.equal(doneHandledByHarness(msg, c, 0), false);
});

test('a done on a card already closed leaves no handled-by-harness row', async (t) => {
  const hive = await floor(t, [{ ...handedOff(), status: 'done' }]);
  hive.send({ to: 'boss', act: 'done', cardId: 'c1', subject: 'c1 done', body: 'finished' }, 'w1');
  assert.equal(hive.logTail(200).some((e) => e.kind === 'done-handled-by-harness'), false);
});
