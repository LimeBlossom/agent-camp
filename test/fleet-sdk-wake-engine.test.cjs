'use strict';

/** Fleet snapshot: a headless SDK wake that runs after a model pick reports the engine it runs on, not the
 *  roster's old one. The Squirtle evidence (card task-20261205143758-1897): the roster still said
 *  antigravity/claude-opus-5-5-medium, quota-blocked on agy-claude, while the wake ran on claude/claude-sonnet-5-5.
 *  Card task-20261205181333-1947: once the wake ends the row keeps that entry until the roster changes (the next pick),
 *  because a headless wake never updates the roster. */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { engineFor } = loadTs('src/main/engineChoice.ts');
const { fleetLiveEntry, fleetQuotaBlocked, sdkWakeEntry } = loadTs('src/main/fleetEngine.ts');

const none = { has: () => false };

const ROSTER = { provider: 'antigravity', model: 'claude-opus-5-5-medium' };
const NEXT_ROSTER = { provider: 'antigravity', model: 'claude-sonnet-5-5-medium' };
const WAKE = { provider: 'claude', model: 'claude-sonnet-5-5' };

/** The wake record the fleet snapshot keeps per agent: the entry the wake ran on and the roster at its start. */
const wakeRecord = (rosterAtStart) => ({ entry: sdkWakeEntry(WAKE.model), rosterAtStart });

/** The state a fleet row hands to quotaBlocked: the engine it reports and the holds keyed to the agent. */
function rowState(id, entry, holds) {
  const engine = engineFor(entry.provider, entry.model);
  return {
    id,
    checkpointRestarts: holds.checkpoint ?? none,
    limitWaits: holds.limit ?? none,
    pendingSwitches: holds.switch ?? none,
    engine,
    engineLimitHits: none,
    agyRefused: !!holds.agyRefused,
    engineExhausted: engine === 'agy-claude' && !!holds.exhaustedAgyClaude
  };
}

test('a running wake after a pick onto claude reports claude, not the roster engine', () => {
  const live = fleetLiveEntry(wakeRecord(ROSTER), ROSTER, true);
  assert.equal(live.onWake, true);
  assert.deepEqual(live.entry, WAKE);
  assert.equal(engineFor(live.entry.provider, live.entry.model), 'claude');
});

test('quota-blocked on the old engine does not carry over to the claude wake', () => {
  const holds = { limit: true, agyRefused: true, exhaustedAgyClaude: true, switch: true };
  const live = fleetLiveEntry(wakeRecord(ROSTER), ROSTER, true);
  assert.equal(fleetQuotaBlocked(rowState('squirtle-mx8ikxoy', live.entry, holds), live.onWake), false);
});

test('without a wake the roster engine still reports its quota block', () => {
  const live = fleetLiveEntry(undefined, ROSTER, false);
  assert.equal(live.onWake, false);
  assert.deepEqual(live.entry, ROSTER);
  const holds = { exhaustedAgyClaude: true };
  assert.equal(fleetQuotaBlocked(rowState('squirtle-mx8ikxoy', live.entry, holds), live.onWake), true);
});

test('a wake on an engine that is itself exhausted is still quota-blocked', () => {
  const live = fleetLiveEntry(wakeRecord(ROSTER), ROSTER, true);
  const state = rowState('squirtle-mx8ikxoy', live.entry, { exhaustedAgyClaude: false });
  state.engineExhausted = true;
  assert.equal(fleetQuotaBlocked(state, live.onWake), true);
});

test('after the wake ends the row keeps the wake entry while the roster has not changed', () => {
  const live = fleetLiveEntry(wakeRecord(ROSTER), ROSTER, false);
  assert.equal(live.onWake, true);
  assert.deepEqual(live.entry, WAKE);
});

test('after the wake ends the old engine holds still do not apply to the kept wake entry', () => {
  const holds = { limit: true, agyRefused: true, exhaustedAgyClaude: true, switch: true };
  const live = fleetLiveEntry(wakeRecord(ROSTER), ROSTER, false);
  assert.equal(fleetQuotaBlocked(rowState('squirtle-mx8ikxoy', live.entry, holds), live.onWake), false);
});

test('a pick after the wake ended hands the row back to the roster engine', () => {
  const live = fleetLiveEntry(wakeRecord(ROSTER), NEXT_ROSTER, false);
  assert.equal(live.onWake, false);
  assert.deepEqual(live.entry, NEXT_ROSTER);
});

test('the wake entry is the claude SDK entry it was given, even when the pick named no model', () => {
  assert.deepEqual(sdkWakeEntry('claude-sonnet-5-5'), { provider: 'claude', model: 'claude-sonnet-5-5' });
  assert.deepEqual(sdkWakeEntry(undefined), { provider: 'claude' });
  assert.equal(engineFor('claude', undefined), 'claude');
});
