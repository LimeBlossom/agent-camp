'use strict';

// A send-back to a live worker whose session ended its turn starts it fresh, even with other cards left in doing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function floor(t, idle) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-idle-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => ['w1']);
  hive.setAgentIdleSource((id) => id === 'w1' && idle);
  const fresh = [];
  hive.setFreshStartHook((agentId, cardId) => { fresh.push([agentId, cardId]); });
  hive.writeTasks([
    { id: 'old', title: 'Old card left in doing', assignee: 'w1', status: 'doing', dependsOn: [], createdAt: '2026-12-05T00:00:00Z' },
    { id: 'c', title: 'Card', assignee: 'w1', status: 'doing', dependsOn: [], createdAt: '2026-12-05T00:00:00Z' }
  ]);
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'god-1', 'outbox', 'm0.json'),
    JSON.stringify({ to: 'w1', act: 'request', subject: 'rework', body: 'again', rework: 'c', escalate: false }), 'utf8');
  await hive.routeOnce();
  hive.flushWritesSync();
  const log = logText(hive).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { fresh, log };
}

test('a worker that ended its turn starts the sent-back card despite another doing card', async (t) => {
  const f = await floor(t, true);
  assert.deepEqual(f.fresh, [['w1', 'c']]);
});

test('a worker mid-turn on another card is not restarted, and the deferral is logged', async (t) => {
  const f = await floor(t, false);
  assert.deepEqual(f.fresh, []);
  assert.ok(f.log.some((r) => r.kind === 'fresh-start-deferred' && r.card === 'c' && r.busyOn === 'old'));
});
