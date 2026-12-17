'use strict';
// The broker's disk boundary: with setBrokerOs the queue, hold and results paths run on an in-memory fs.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { withFixedMemory } = require('../test-support/unity-broker-mem.cjs');
const { fakeBrokerFs } = require('../test-support/fake-broker-fs.cjs');
const { setAgentTimeZoneReader } = loadTs('src/main/agentTime.ts');
const { UnityBroker, unityHoldReason, setBrokerOs } = loadTs('src/main/unityBroker.ts');

function setup(t, seed = {}) {
  const disk = fakeBrokerFs(seed);
  setBrokerOs({ fs: disk.fs });
  t.after(() => setBrokerOs());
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
    startDisplay: async () => { throw new Error('no display expected'); },
  }));
  return { disk, broker, notes, logs };
}

test('unityHoldReason reads the hold file through the injected disk', (t) => {
  const { disk } = setup(t, { '/hive/unity-hold.json': JSON.stringify({ reason: 'license review', since: '2026-11-21T00:00:00Z' }) });
  assert.equal(unityHoldReason('/hive', 'a1'), 'unity-hold: license review');
  assert.equal(unityHoldReason('/hive', 'a2'), 'unity-hold: license review');
  disk.files.delete('/hive/unity-hold.json');
  assert.equal(unityHoldReason('/hive', 'a1'), null);
});

test('a hold refuses a queued request on the fake disk and writes no run folder content outside the fake', async (t) => {
  setAgentTimeZoneReader(() => 'America/Chicago');
  t.after(() => setAgentTimeZoneReader(null));
  const { disk, broker } = setup(t, {
    '/hive/unity-hold.json': JSON.stringify({ reason: 'Lime license review', since: '2026-11-21T01:37:00Z' }),
    '/ws/Game/ProjectSettings/ProjectVersion.txt': 'm_EditorVersion: 6000.3.11f1\n',
  });
  const f = '/hive/agents/a1/unity-requests/held.json';
  disk.fs.mkdirSync('/hive/agents/a1/unity-requests');
  disk.fs.writeFileSync(f, JSON.stringify({ project: '/ws/Game', args: ['-quit'] }));
  const out = await broker.handle('a1', f);
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, false);
  assert.equal(out.result.reason, 'unity-hold: Lime license review');
});
