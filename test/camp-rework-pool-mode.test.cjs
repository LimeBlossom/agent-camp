'use strict';

// A rework on a pool-claimed card moves it blocked -> todo through planTaskMessage; the send-back must be applied.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rework-pool-mode-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', assignment: 'pool', status: 'blocked', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-05T00:00:00Z' }]);
  let n = 0;
  const send = async () => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'god-1', 'outbox', `m${n++}.json`),
      JSON.stringify({ to: 'w1', act: 'request', subject: 'rework', body: 'again', rework: 'c', escalate: false }), 'utf8');
    await hive.routeOnce();
  };
  const card = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const ignored = () => (hive.flushWritesSync(), logText(hive).split('\n').filter(Boolean)
    .map((l) => JSON.parse(l)).filter((r) => r.kind === 'rework-ignored'));
  return { send, card, ignored };
}

test('a rework on a pool-claimed card is applied, not ignored', async (t) => {
  const f = await floor(t);
  await f.send();
  assert.deepEqual(f.ignored(), []);
  assert.equal(f.card().status, 'todo');
});
