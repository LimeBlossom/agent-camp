'use strict';
// 2026-12-23 05:48: Camp logged camp-quit, its process took over 20 s to end on a loaded disk, the watchdog threw
// "The previous Camp process did not exit." and no Camp ran until a person started one.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { waitForOldCampExit, runCampRestartWatchdog } = loadTs('src/main/campRestart.ts');

function oldCamp({ goneAt, otherAt = Infinity }) {
  let clock = 0;
  const kills = [];
  return { kills, deps: {
    running: () => clock < goneAt, kill: () => kills.push(clock), otherStarted: () => clock >= otherAt,
    now: () => clock, wait: async () => { clock += 1_000; },
  } };
}

test('an old Camp that takes 5 minutes to end is killed once and waited out', async () => {
  const { deps, kills } = oldCamp({ goneAt: 300_000 });
  assert.equal(await waitForOldCampExit(deps), true);
  assert.deepEqual(kills, [20_000]);
});

test('an old Camp that ends in time is not killed', async () => {
  const { deps, kills } = oldCamp({ goneAt: 5_000 });
  assert.equal(await waitForOldCampExit(deps), true);
  assert.deepEqual(kills, []);
});

test('a Camp started by somebody else during the wait is left alone: no launch, no rollback', async () => {
  const { deps } = oldCamp({ goneAt: 300_000, otherAt: 60_000 });
  const calls = [];
  await runCampRestartWatchdog({
    token: 't', execPath: '/new', rollbackPath: '/old', expectedSha: 'a'.repeat(40), timeoutMs: 20,
    waitForOldExit: () => waitForOldCampExit(deps),
    launch: async () => { calls.push('launch'); }, stopReplacement: async () => { calls.push('stop'); },
    readStartupEvents: () => [], now: () => 0, wait: async () => {}, fileFailure: (s) => calls.push(s),
  });
  assert.deepEqual(calls, []);
});
