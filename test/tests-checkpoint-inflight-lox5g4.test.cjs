'use strict';

// Card task-20261212155434-lox5g4: a repeat testsReady for the same card+head while the first is still
// awaiting holdsFix must not settle, hold mail and restart a second time.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');

const base = { branch: 'charmander/fix', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement', uncovered: [] };

function rig() {
  const s = { settled: 0, fresh: 0, held: 0 };
  let release;
  const gate = new Promise((r) => { release = r; });
  const cp = createTestsCheckpoint({
    turnsHeld: () => false,
    agent: () => ({ id: 'charmander', name: 'Charmander', isGod: false, role: 'Senior Software Developer', current: { provider: 'claude', model: 'm' }, walk: [], live: true }),
    card: () => ({ id: 'c1', assignee: 'charmander' }),
    holdsFix: async () => { await gate; return false; },
    writeHandoff: async () => {},
    settle: () => { s.settled++; },
    holdMail: () => { s.held++; },
    releaseMail: () => {},
    tell: () => {},
    switcher: { freshRestart: async () => { s.fresh++; return { ok: true, state: 'switching' }; } },
    ledger: () => {}
  });
  return { s, cp, release };
}

test('same card+head while the first signal is in flight: one restart', async () => {
  const { s, cp, release } = rig();
  const a = cp.onSignal('charmander', 'c1', base);
  const b = cp.onSignal('charmander', 'c1', base);
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.fired, true);
  assert.equal(rb.fired, false);
  assert.deepEqual(s, { settled: 1, fresh: 1, held: 1 });
});

test('a different head is not blocked, and the key is released after the run', async () => {
  const { s, cp, release } = rig();
  release();
  await cp.onSignal('charmander', 'c1', base);
  await cp.onSignal('charmander', 'c1', { ...base, head: 'ffff00001111' });
  assert.equal(s.fresh, 2);
});
