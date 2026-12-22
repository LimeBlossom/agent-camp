'use strict';

// restart_agent on an agent whose first open card cannot start in its worktree (card task-20261205195843-1970).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { createAgentRestarter } = loadTs('src/main/agentRestart.ts');

const MODEL = { provider: 'claude', model: 'claude-sonnet-5-6' };

test('a card that cannot start falls back to the next startable card, and the Boss hears of the refusal once', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-fallback-'));
  t.after(() => rmTree(home));
  fs.writeFileSync(path.join(home, 'projects.json'), JSON.stringify([{ name: 'Ok', repo: null }]));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w-1', name: 'Creed', provider: 'claude', cwd: home });
  hive.writeTasks([
    { id: 'broken', title: 'B', assignee: 'w-1', status: 'todo', dependsOn: [], priority: 'high', createdAt: '2026-10-02T07:00:00.000Z', project: 'NoSuchProject' },
    { id: 'fine', title: 'F', assignee: 'w-1', status: 'todo', dependsOn: [], priority: 'low', createdAt: '2026-10-03T07:00:00.000Z', project: 'Ok' }
  ]);
  const sent = [];
  hive.send = (m) => { sent.push(m); };
  const meta = { id: 'w-1', name: 'Creed' };
  for (let i = 0; i < 3; i++) {
    const ctx = await hive.workerContext(meta, home, false);
    assert.ok(ctx.cwd, 'the agent still gets a start folder from the startable card');
  }
  assert.equal(sent.length, 1, 'one refusal notice, not one per attempt');
  assert.match(sent[0].subject, /cannot start card broken/);
});

test('when every card is refused the spawn still fails with the refusal reason', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-fallback-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w-1', name: 'Creed', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'broken', title: 'B', assignee: 'w-1', status: 'todo', dependsOn: [], priority: 'high', createdAt: '2026-10-02T07:00:00.000Z' }]);
  hive.send = () => {};
  await assert.rejects(hive.workerContext({ id: 'w-1', name: 'Creed' }, home, false), /Cannot start Creed on card broken/);
});

function restarter(startFresh) {
  return createAgentRestarter({
    now: () => 1_800_000_000_000,
    bossId: () => 'chief',
    recentActivityMs: () => 0,
    agent: (id) => (id === 'worker' ? { id, isGod: false, current: MODEL, ladder: [MODEL], dormant: true } : id === 'chief' ? { id, isGod: true, current: MODEL, ladder: [MODEL] } : null),
    currentCard: () => ({ id: 'doing-card', status: 'doing' }),
    choices: () => [MODEL],
    writeHandoff: async () => {},
    stopTree: async () => true,
    startFresh,
    appendLog: () => {},
    noteCard: () => {}
  });
}

test('restart_agent returns the spawn refusal, stated once', async () => {
  const why = 'Cannot start Grookey on card x: the worktree has a detached HEAD';
  const r = await restarter(async () => ({ error: why })).restart('chief', { agentId: 'worker', reason: 'hung' });
  assert.equal(r.ok, false);
  assert.ok(r.error.includes(why), r.error);
  assert.equal(r.error.split('did not start').length - 1, 1, 'the phrase is not repeated');
});

test('restart_agent says what it waited for when no refusal was recorded', async () => {
  const r = await restarter(async () => false).restart('chief', { agentId: 'worker', reason: 'hung' });
  assert.equal(r.ok, false);
  assert.match(r.error, /no reason given/i);
});
