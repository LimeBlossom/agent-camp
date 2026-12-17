'use strict';

/**
 * Card camp-checkpoint-stubs-read-as-fix: a testsReady head with red tests plus compile stubs in non-test source
 * (WWR MoveUndoHistory, 12-11) was read as "already holds the fix", so no implement session started and the card
 * bounced at review on its red tests. Non-test files changing is not the fix: the checkpoint settles fix-in-head only
 * when the worker's declared run (the card's result, written with testsReady by finish_card) reads green.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const mod = loadTs('src/main/testsCheckpoint.ts');
const { createTestsCheckpoint } = mod;

const READY = { branch: 'charmander/undo', worktree: '/tmp/wt', head: 'ac4adf97e5f6', then: 'implement' };

/** The checkpoint over stubbed deps; holdsFix is true (the head changes non-test source, as stubs do). */
function rig(result) {
  const s = { settled: [], handoffs: [], fresh: [], held: [], ledger: [] };
  const cp = createTestsCheckpoint({
    agent: () => ({ id: 'charmander', name: 'Charmander', isGod: false, role: 'Senior Software Developer', current: { provider: 'claude', model: 'm' }, walk: [], live: true }),
    card: () => ({ id: 'c1', assignee: 'charmander', ...(result === undefined ? {} : { result }) }),
    writeHandoff: async (id) => { s.handoffs.push(id); },
    settle: (cardId, note) => { s.settled.push({ cardId, note }); },
    holdMail: (id) => { s.held.push(id); },
    releaseMail: () => {},
    tell: () => {},
    switcher: { freshRestart: async (id, reason) => { s.fresh.push({ id, reason }); return { ok: true, state: 'switching' }; } },
    ledger: (ev) => s.ledger.push(ev),
    turnsHeld: () => false,
    holdsFix: async () => true
  });
  return { s, cp };
}

function assertImplementStarts(s, r) {
  assert.equal(r.fired, true, 'the implement session starts');
  assert.equal(s.fresh.length, 1, 'one fresh restart');
  assert.equal(s.handoffs.length, 1, 'handoff written for the implement session');
  assert.ok(!s.settled.some((e) => /already (holds|in)/i.test(e.note)), 'not settled as fix-in-head');
  assert.ok(!s.ledger.some((e) => e.phase === 'fix-in-head'));
}

test('stubs in non-test source with a red declared run (Failed 7): implement session starts', async () => {
  const { s, cp } = rig('7 new red tests for MoveUndoHistory plus compile stubs. Failed 7, Passed 0.');
  assertImplementStarts(s, await cp.onSignal('charmander', 'c1', READY));
});

test('stubs with a node-style red summary (2 fail/3 pass): implement session starts', async () => {
  const { s, cp } = rig('tests step handed off: 2 fail/3 pass');
  assertImplementStarts(s, await cp.onSignal('charmander', 'c1', READY));
});

test('non-test files changed and no run declared: implement session starts (no green evidence)', async () => {
  const { s, cp } = rig('Added undo tests and stubs.');
  assertImplementStarts(s, await cp.onSignal('charmander', 'c1', READY));
});

test('non-test files changed and the card has no result at all: implement session starts', async () => {
  const { s, cp } = rig(undefined);
  assertImplementStarts(s, await cp.onSignal('charmander', 'c1', READY));
});

test('a green declared run with non-test files still settles fix-in-head (card 2176 kept)', async () => {
  const { s, cp } = rig('Tests and fix in one commit: 12 passed, 0 failed');
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, false);
  assert.equal(s.fresh.length, 0);
  assert.match(s.settled[0].note, /already (holds|in)/i);
});

test('declaredRun reads verbatim counts: red, green or unknown', () => {
  const { declaredRun } = mod;
  assert.equal(typeof declaredRun, 'function', 'testsCheckpoint exports declaredRun');
  for (const red of ['Failed 7', 'Failed: 7, Passed: 0', '7 failed, 3 passed', '2 fail/3 pass', '# pass 3\n# fail 2', '1 failing', '3 passed 2 failed', 'Tests: 3 passed 2 failed']) {
    assert.equal(declaredRun(red), 'red', red);
  }
  for (const green of ['12 passed, 0 failed', '# pass 12\n# fail 0', 'Passed 5', '99/99 pass', 'tests 4 pass 4 fail 0']) {
    assert.equal(declaredRun(green), 'green', green);
  }
  for (const none of ['', 'Added stubs', '7 new red tests', undefined]) {
    assert.equal(declaredRun(none), null, String(none));
  }
});
