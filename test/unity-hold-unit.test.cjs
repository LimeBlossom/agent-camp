'use strict';
// The Unity hold on the broker's in-memory disk: refusals, per-request re-reads, the allow list and an unreadable hold file.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');
const { fakeBrokerFs } = require('../test-support/fake-broker-fs.cjs');
const { setAgentTimeZoneReader } = loadTs('src/main/agentTime.ts');
const { UnityBroker, unityHoldReason, setBrokerOs, UNITY_HOLD_FILE } = loadTs('src/main/unityBroker.ts');

const HOLD = '/hive/unity-hold.json';
function setup(t, seed = {}) {
  const disk = fakeBrokerFs({ '/ws/Game/ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 6000.3.11f1\n', ...seed });
  disk.fs.mkdirSync('/hive');
  setBrokerOs({ fs: disk.fs });
  t.after(() => setBrokerOs());
  const displays = { started: 0 };
  const notes = [];
  const logs = [];
  const broker = new UnityBroker(withFixedMemory({
    hiveRoot: () => '/hive',
    agent: (id) => (id === 'a1' ? { unity: true, cwd: '/ws', extraDirs: [] } : null),
    notify: (id, subject, body) => notes.push({ id, subject, body }),
    log: (e) => logs.push(e),
    editorRoot: () => '/Editor',
    bwrapPath: '/nonexistent/bwrap',
    home: '/userhome',
    killGraceSec: 1,
    agentCooldownSec: () => 0,
    unityProcesses: () => [],
    startDisplay: async () => { displays.started++; throw new Error('no display expected'); },
  }));
  const request = (name) => {
    const f = '/hive/agents/a1/unity-requests/' + name;
    disk.fs.mkdirSync('/hive/agents/a1/unity-requests');
    disk.fs.writeFileSync(f, JSON.stringify({ project: '/ws/Game', args: ['-quit'] }));
    return f;
  };
  const hold = (body) => disk.fs.writeFileSync(HOLD, typeof body === 'string' ? body : JSON.stringify(body));
  return { disk, broker, notes, logs, displays, request, hold, unhold: () => disk.files.delete(HOLD) };
}

test('the hold file lives at <hive>/unity-hold.json', () => {
  assert.equal(UNITY_HOLD_FILE, 'unity-hold.json');
});

test('a hold refuses the run: no display, a failed unity-run event, and an inform naming the hold', async (t) => {
  setAgentTimeZoneReader(() => 'America/Chicago');
  t.after(() => setAgentTimeZoneReader(null));
  const h = setup(t);
  h.hold({ reason: 'Lime license review', since: '2026-11-21T01:37:00Z' });
  const out = await h.broker.handle('a1', h.request('held.json'));
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, false);
  assert.equal(out.result.reason, 'unity-hold: Lime license review');
  assert.equal(h.displays.started, 0, 'no private display either');
  assert.deepEqual(h.logs.map((e) => e.kind), ['unity-run'], 'no unity-run-start');
  assert.equal(h.logs[0].ok, false);
  assert.equal(h.logs[0].reason, 'unity-hold: Lime license review');
  assert.equal(h.notes.length, 1);
  assert.equal(h.notes[0].id, 'a1');
  assert.match(h.notes[0].body, /unity-hold: Lime license review/);
  assert.match(h.notes[0].body, /since 2026-11-20 19:37 CST;/, 'the inform says since when');
  assert.equal(h.disk.fs.existsSync('/hive/agents/a1/unity-requests/.failed/held.json'), true);
});

test('the hold is read at each request: set, then cleared, then set again, with no restart', async (t) => {
  const h = setup(t);
  h.hold({ reason: 'pause', since: '2026-11-21T00:00:00Z' });
  assert.equal((await h.broker.handle('a1', h.request('one.json'))).result.reason, 'unity-hold: pause');
  h.unhold();
  assert.equal(unityHoldReason('/hive', 'a1'), null);
  h.hold({ reason: 'again', since: '2026-11-21T00:05:00Z' });
  assert.equal((await h.broker.handle('a1', h.request('three.json'))).result.reason, 'unity-hold: again');
});

test('an allow list exempts the named agent and still holds everyone else', (t) => {
  const h = setup(t);
  h.hold({ reason: 'pause', since: '2026-11-21T00:00:00Z', allow: ['a1'] });
  assert.equal(unityHoldReason('/hive', 'a2'), 'unity-hold: pause');
  assert.equal(unityHoldReason('/hive', 'a1'), null);
});

test('an unreadable hold file holds every run rather than letting them through', (t) => {
  const h = setup(t);
  assert.equal(unityHoldReason('/hive', 'a1'), null, 'no file, no hold');
  h.hold('{not json');
  assert.match(unityHoldReason('/hive', 'a1'), /^unity-hold: .*unity-hold\.json/);
  h.hold({ since: '2026-11-21T00:00:00Z' });
  assert.match(unityHoldReason('/hive', 'a1'), /^unity-hold: /, 'a hold with no reason still holds');
});
