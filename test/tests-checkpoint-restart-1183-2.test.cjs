'use strict';

// Card followup-task-20261213160017-1183-2 (folds -3..-13): the tests checkpoint after a successful restart.
// API pinned by these tests (red until the implement step):
//  - deps.settle(cardId, note, outcome, head): the checkpoint records the testsReady head it settled; settle runs before holdMail and freshRestart.
//  - checkpointSettledFor(card, agentId) is true only for testsCheckpoint {state:'done', assignee: agentId, head} whose head equals
//    card.testsReady.head (a direct {state:'done'} with no assignee, or a settle for an earlier head, settles nothing).
//  - the in-flight key includes the agent: card+head+assignee.
//  - createCheckpointMail(send, store?): send(cardId, agentId); store {read(): Record<string,string>, write(held)} persists holds;
//    recoverPending() (run once at Camp start) sends every persisted hold and clears the store, so a Camp restart never loses the mail.
//  - hive.sendCheckpointMail(cardId, agentId) mails nobody when the card is no longer assigned to agentId.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createTestsCheckpoint, checkpointSettledFor } = loadTs('src/main/testsCheckpoint.ts');
const { createCheckpointMail } = loadTs('src/main/restartGuard.ts');

const ready = { branch: 'charmander/fix', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement', uncovered: [] };
const view = (id) => ({ id, name: id, isGod: false, role: 'Senior Software Developer', current: { provider: 'claude', model: 'm' }, walk: [], live: true });

function rig(over = {}) {
  const log = [];
  let assignee = 'charmander';
  const cp = createTestsCheckpoint({
    agent: (id) => view(id),
    card: () => ({ id: 'c1', assignee }),
    writeHandoff: async () => {},
    settle: (...a) => { log.push(['settle', ...a]); if (over.settleThrows && !(over.settleOk && over.settleOk.v)) throw new Error('settle failed'); },
    holdMail: (id) => { log.push(['hold', id]); },
    releaseMail: (id) => { log.push(['release', id]); },
    tell: () => {},
    turnsHeld: () => false,
    switcher: { freshRestart: async (id) => { log.push(['restart', id]); return { ok: true, state: 'switching' }; } },
    ledger: (e) => { log.push(['ledger', e.phase]); },
    ...over.deps
  });
  return { cp, log, reassign: (a) => { assignee = a; } };
}

test('card 1183-2: settle records the testsReady head and runs before the mail hold and the restart', async () => {
  const { cp, log } = rig();
  await cp.onSignal('charmander', 'c1', ready);
  const order = log.filter((e) => ['settle', 'hold', 'restart'].includes(e[0]));
  assert.deepEqual(order.map((e) => e[0]), ['settle', 'hold', 'restart']);
  assert.equal(order[0][4], ready.head); // settle(cardId, note, outcome, head)
});

test('card 1183-2: a settle that throws starts no restart, holds no mail and leaves no stale key', async () => {
  const settleOk = { v: false };
  const { cp, log } = rig({ settleThrows: true, settleOk });
  await cp.observe('charmander', 'c1', ready);
  assert.equal(log.some((e) => e[0] === 'restart' || e[0] === 'hold'), false);
  assert.ok(log.some((e) => e[0] === 'ledger' && e[1] === 'signal-failed'));
  // same instance, settle healthy again: the key was released, so the signal fires and restarts exactly once
  settleOk.v = true;
  assert.equal((await cp.onSignal('charmander', 'c1', ready)).fired, true);
  assert.equal(log.filter((e) => e[0] === 'restart').length, 1);
});

test('card 1183-2: after a successful restart the checkpoint is already settled, so a later done (even after a Camp restart) arms no second restart', async () => {
  const card = { id: 'c1', assignee: 'charmander', testsReady: { head: ready.head } };
  const log = [];
  const make = () => createTestsCheckpoint({
    agent: (id) => view(id), card: () => card, writeHandoff: async () => {},
    settle: (id, note, outcome, head) => { card.testsCheckpoint = { state: 'done', outcome, head, assignee: card.assignee }; },
    holdMail: () => {}, releaseMail: () => {}, tell: () => {}, turnsHeld: () => false,
    switcher: { freshRestart: async (id) => { log.push(['restart', id]); return { ok: true, state: 'switching' }; } },
    ledger: () => {}
  });
  await make().onSignal('charmander', 'c1', ready);
  assert.equal(log.length, 1);
  // Camp restarts here (new instance, in-memory state gone); the worker's red tests-only done is gate-checked.
  assert.equal(checkpointSettledFor(card, 'charmander'), true);
  // a same-head re-signal after the restart never restarts twice because the gate sees it settled
  assert.equal(checkpointSettledFor({ ...card, assignee: 'bulbasaur' }, 'bulbasaur'), false);
});

test('card 1183-2: a checkpoint settled for one head does not settle another head', () => {
  const card = (cp, head = 'B') => ({ testsReady: { head }, testsCheckpoint: cp });
  assert.equal(checkpointSettledFor(card({ state: 'done', assignee: 'a', head: 'B' }), 'a'), true);
  assert.equal(checkpointSettledFor(card({ state: 'done', assignee: 'a', head: 'A' }), 'a'), false);
});

test('card 1183-2: a direct {state:"done"} with no assignee or head settles nothing', () => {
  assert.equal(checkpointSettledFor({ testsReady: { head: 'B' }, testsCheckpoint: { state: 'done' } }, 'a'), false);
  assert.equal(checkpointSettledFor({ testsReady: { head: 'B' }, testsCheckpoint: { state: 'asked', assignee: 'a', head: 'B' } }, 'a'), false);
});

test('card 1183-2: the same card+head signalled for a new assignee after a reassignment is not dropped', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const r = rig({ deps: { holdsFix: async () => { await gate; return false; } } });
  const first = r.cp.onSignal('charmander', 'c1', ready);
  r.reassign('bulbasaur');
  const second = r.cp.onSignal('bulbasaur', 'c1', ready);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(b.fired, true);
  assert.equal(a.fired, false);
});

function store(initial = {}) {
  const s = { held: { ...initial }, read() { return { ...s.held }; }, write(h) { s.held = { ...h }; } };
  return s;
}

test('card 1183-2: a Camp restart keeps a held checkpoint mail and recoverPending sends it once', () => {
  const st = store();
  const sent1 = [];
  const before = createCheckpointMail((cardId, agentId) => sent1.push([cardId, agentId]), st);
  before.hold('charmander', 'c1');
  assert.deepEqual(st.held, { charmander: 'c1' });
  // Camp restarts: a new instance over the same store.
  const sent2 = [];
  const after = createCheckpointMail((cardId, agentId) => sent2.push([cardId, agentId]), st);
  after.recoverPending();
  assert.deepEqual(sent2, [['c1', 'charmander']]);
  assert.deepEqual(st.held, {});
  after.recoverPending();
  assert.equal(sent2.length, 1);
});

test('card 1183-2: release and drop clear the persisted hold, and release names the agent the hold was taken for', () => {
  const st = store();
  const sent = [];
  const m = createCheckpointMail((cardId, agentId) => sent.push([cardId, agentId]), st);
  m.hold('charmander', 'c1');
  m.release('charmander');
  assert.deepEqual(sent, [['c1', 'charmander']]);
  assert.deepEqual(st.held, {});
  m.hold('bulbasaur', 'c2');
  m.drop('bulbasaur');
  assert.deepEqual(st.held, {});
});
