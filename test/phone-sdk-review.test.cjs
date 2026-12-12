'use strict';

/**
 * camp-phone-sdk-agents-review-fixes: the phone lists an SDK worker only when the app knows it (a stale
 * enrolled id is not a ghost row), lists each id once, tolerates a missing or null `sdk` dep, and never
 * reads a headless worker's terminal output from the page.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { phoneSnapshot } = loadTs('src/main/phone.ts');
const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');

const SQ = 'squirtle-mx8ikxoy';
const NOW = Date.parse('2026-12-05T01:00:00Z');
const wake = (running, stalled = false) => ({ running, lastStreamAt: NOW, queuedMessageIds: [], stalled });
const snap = (state, sdk) => phoneSnapshot({
  token: () => 't', state: () => state, tasks: () => ({ tasks: [] }), patchTask: () => false,
  sendToGod: () => {}, enqueue: () => false, ...(sdk === undefined ? {} : { sdk: () => sdk })
}, 'build');

test('a stale enrolled id that the app does not know is not a ghost row', () => {
  const s = snap({ agents: [], restorableAgents: [{ id: SQ, name: 'Squirtle' }] }, { enrolled: [SQ, 'retired-id'], wakes: {} });
  assert.equal(s.agents.some((a) => a.id === 'retired-id'), false, 'no row for an unknown id');
  assert.equal(s.agents.some((a) => a.id === SQ), true, 'the known worker still shows');
  assert.equal(s.dormant.some((a) => a.id === 'retired-id'), false);
});

test('an enrolled id already on the PTY list appears exactly once', () => {
  const state = { agents: [{ id: 'pk-1', name: 'Pikachu', status: 'working' }], restorableAgents: [] };
  const s = snap(state, { enrolled: ['pk-1', 'pk-1'], wakes: { 'pk-1': wake(true) } });
  assert.equal(s.agents.filter((a) => a.id === 'pk-1').length, 1);
  assert.equal(s.agents.find((a) => a.id === 'pk-1').status, 'working');
  assert.equal(s.agents.find((a) => a.id === 'pk-1').headless, undefined);
});

test('a duplicated enrolled id is listed once', () => {
  const state = { agents: [], restorableAgents: [{ id: SQ, name: 'Squirtle' }] };
  const s = snap(state, { enrolled: [SQ, SQ], wakes: {} });
  assert.equal(s.agents.filter((a) => a.id === SQ).length, 1);
});

test('a missing, undefined or null sdk dep does not throw and lists no SDK rows', () => {
  const state = { agents: [{ id: 'pk-1', name: 'Pikachu', status: 'idle' }], restorableAgents: [{ id: SQ, name: 'Squirtle' }] };
  for (const sdk of [undefined, null]) {
    const s = snap(state, sdk);
    assert.deepEqual(s.agents.map((a) => a.id), ['pk-1']);
    assert.equal(s.agents.some((a) => a.headless), false);
    assert.deepEqual(s.dormant.map((a) => a.id), [SQ]);
  }
  const noDep = snap(state);
  assert.deepEqual(noDep.agents.map((a) => a.id), ['pk-1']);
});

test('the page never reads a headless worker\'s terminal output', () => {
  assert.match(PHONE_PAGE, /function headlessId\(id\)/, 'the page knows a headless row by its id');
  assert.match(PHONE_PAGE, /function loadTail\(id\) \{\s*if \(headlessId\(id\)\) return;/,
    'loadTail refuses a headless id, so the poll restore of an old open panel cannot fetch it');
  assert.match(PHONE_PAGE, /if \(!a\.headless\) \{\s*var tb = el\('button', 'tailbtn'/, 'the Show output button is hidden for headless rows');
});
