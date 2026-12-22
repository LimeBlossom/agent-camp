'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const OLD = { provider: 'antigravity', model: 'gemini-3-pro' };
const NEXT = { provider: 'codex', model: 'gpt-5.4' };

function rig(startFresh) {
  const { createAgentRestarter } = loadTs('src/main/agentRestart.ts');
  const logs = [];
  const c = createAgentRestarter({
    now: () => 1_800_000_000_000,
    bossId: () => 'chief',
    recentActivityMs: () => 5 * 60_000,
    agent: (id) => id === 'worker' ? { id, isGod: false, current: OLD, ladder: [OLD, NEXT], live: true, lastActivityAt: 0 } : id === 'chief' ? { id, isGod: true, current: OLD, ladder: [OLD], live: true, lastActivityAt: 0 } : null,
    currentCard: () => ({ id: 'current', status: 'todo', assignee: 'worker', brief: 'b' }),
    choices: () => [OLD, NEXT],
    writeHandoff: async () => {},
    stopTree: async () => true,
    startFresh,
    appendLog: (e) => logs.push(e),
    noteCard: () => {}
  });
  return { logs, restart: () => c.restart('chief', { agentId: 'worker', reason: 'stuck' }) };
}

test('a session still starting after the wait is reported as starting, not as a failure', async () => {
  const { restart } = rig(async () => ({ starting: 'no session in 30s; the spawn is still in flight' }));
  const r = await restart();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.starting, /still in flight/);
});

test('a spawn refusal is still a failure', async () => {
  const { restart } = rig(async () => ({ error: 'could not switch' }));
  const r = await restart();
  assert.equal(r.ok, false);
});
