'use strict';

/**
 * Card 2176: a testsReady head that already holds the fix (the commit changes non-test source) must not
 * restart the worker to "implement". The checkpoint settles, tells the worker to continue, writes no handoff, restarts nothing.
 * A red head (tests only) restarts as before. holdsFix is the tested seam; the git side is headHoldsFix.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');
const { onlyTestFiles } = loadTs('src/main/testsCheckpoint.ts');

const READY = { branch: 'charmander/fix', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement' };

function rig(holdsFix) {
  const s = { settled: [], handoffs: [], fresh: [], held: [], ledger: [], told: [] };
  const cp = createTestsCheckpoint({
    turnsHeld: () => false,
    agent: () => ({ id: 'charmander', name: 'Charmander', isGod: false, role: 'Senior Software Developer', current: { provider: 'claude', model: 'm' }, walk: [], live: true }),
    // The declared run reads green: a fix-in-head settle needs the worker's run passing, not only non-test files.
    card: () => ({ id: 'c1', assignee: 'charmander', result: 'Tests and fix in one commit: 5 passed, 0 failed' }),
    writeHandoff: async (id) => { s.handoffs.push(id); },
    settle: (cardId, note) => { s.settled.push({ cardId, note }); },
    holdMail: (id) => { s.held.push(id); },
    releaseMail: () => {},
    switcher: { freshRestart: async (id, reason) => { s.fresh.push({ id, reason }); return { ok: true, state: 'switching' }; } },
    tell: (id, cardId, body) => { s.told.push({ id, cardId, body }); },
    ledger: (ev) => s.ledger.push(ev),
    ...(holdsFix ? { holdsFix } : {})
  });
  return { s, cp };
}

test('tests and fix in one commit: checkpoint settles, no restart, no handoff, no implement mail', async () => {
  const { s, cp } = rig(async () => true);
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, false, 'no restart fired');
  assert.equal(s.fresh.length, 0);
  assert.equal(s.handoffs.length, 0);
  assert.equal(s.held.length, 0);
  assert.equal(s.settled.length, 1, 'checkpoint settled so it never repeats');
  assert.match(s.settled[0].note, /already (holds|in)/i);
  assert.ok(s.ledger.some((e) => e.kind === 'tests-checkpoint' && e.phase === 'fix-in-head'));
});

test('fix in head tells the worker to continue', async () => {
  const { s, cp } = rig(async () => true);
  await cp.onSignal('charmander', 'c1', READY);
  assert.equal(s.told.length, 1);
  assert.deepEqual([s.told[0].id, s.told[0].cardId], ['charmander', 'c1']);
  assert.match(s.told[0].body, /Continue the card in this session/);
});

test('red testsReady head (tests only): implement restart as today', async () => {
  const { s, cp } = rig(async () => false);
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, true);
  assert.equal(s.fresh.length, 1);
});

test('a holdsFix that throws fails closed to the restart', async () => {
  const { s, cp } = rig(async () => { throw new Error('git down'); });
  assert.equal((await cp.onSignal('charmander', 'c1', READY)).fired, true);
  assert.equal(s.fresh.length, 1);
});

test('onlyTestFiles: test paths only vs any source file', () => {
  assert.equal(onlyTestFiles(['test/a.test.cjs', 'test-support/x.cjs']), true);
  assert.equal(onlyTestFiles(['test/a.test.cjs', 'src/main/hive.ts']), false);
  assert.equal(onlyTestFiles([]), true, 'nothing changed holds no fix');
  assert.equal(onlyTestFiles(['Assets/Tests/FooTests.cs']), true);
  assert.equal(onlyTestFiles(['Assets/Scripts/Foo.cs', 'Assets/Tests/FooTests.cs']), false);
  assert.equal(onlyTestFiles(['Game.Tests/Foo.cs', 'a/b_test.go', 'pkg/test_x.py', 'X/FooSpec.cs']), true);
  assert.equal(onlyTestFiles(['Assets/Scripts/Latest.cs', 'Assets/Tests/FooTests.cs']), false);
});
