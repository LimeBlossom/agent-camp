'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fx = require('../test-support/merge-every-project-1240-review-fixture.cjs');
const { until } = require('../test-support/wait.cjs');

test('settled returns on a floor with no end signal while Date is frozen', { timeout: 60000 }, async (t) => {
  const f = await fx.floor(t, { typed: true });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await f.settled();
  assert.equal(f.isDone(), false);
});

test('f.until names its condition on stderr before the wait ends', async (t) => {
  const f = await fx.floor(t, { typed: true });
  let written = '';
  t.mock.method(process.stderr, 'write', (chunk) => { written += chunk; return true; });
  let open = false;
  const waiting = f.until(() => open, 'LABEL-x');
  const atStart = written;
  open = true;
  await waiting;
  assert.match(atStart, /waiting for LABEL-x/);
});

const never = () => { let release; const p = new Promise((r) => { release = r; }); return { p, release }; };
const lane = (name) => (hive) => { const h = never(); hive[name] = h.p; return h.release; };
const TERMS = {
  campSuiteLane: lane('campSuiteLane'),
  campSuiteLane2: lane('campSuiteLane2'),
  gtSuiteLane: lane('gtSuiteLane'),
  campMergeLane: lane('campMergeLane'),
  earlyConflictChain: lane('earlyConflictChain'),
  campSuitePending: (hive) => { hive.campSuitePending = 1; return () => { hive.campSuitePending = 0; }; },
  campSuiteJobs: (hive) => { hive.campSuiteJobs.push({ position: 1, branch: 'held', target: 'main', run: async () => {} }); return () => { hive.campSuiteJobs.length = 0; }; },
  preMergeInFlight: (hive) => { hive.preMergeInFlight.add('held'); return () => hive.preMergeInFlight.delete('held'); }
};

// One row per term of the drain: hold only that term busy, settled must not return until it is released.
for (const [term, hold] of Object.entries(TERMS)) {
  test('settled stays pending while ' + term + ' is busy', async (t) => {
    const f = await fx.floor(t, { typed: true });
    const release = hold(f.hive);
    let passes = 0;
    const route = f.hive.routeSettled.bind(f.hive);
    f.hive.routeSettled = () => { passes++; return route(); };
    let returned = false;
    const settled = f.settled().then(() => { returned = true; });
    await until(() => returned || passes >= 3);
    assert.equal(returned, false, 'settled returned with ' + term + ' still busy');
    release();
    await settled;
  });
}
