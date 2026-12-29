'use strict';
// Card 4837: the spawn itself (spawnAgentProcess), not just the trust helper, must refuse a Claude start whose
// cwd cannot be trusted, and the cwd it trusts must be the one Claude is launched in (hive.ensureAgent can
// replace opts.cwd with the card worktree / scratch folder before the trust call).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { spawnWith, noop } = require('../test-support/spawn-agent-process.cjs');
const { agentLabel, withAgentSessionName, withBossRemoteControl } = loadTs('src/main/agentSessionName.ts');

function harness({ trust, injCwd }) {
  const logs = [];
  const trusted = [];
  const bindings = {
    expandTilde: (s) => s,
    readConfig: () => ({}),
    isLocalOnlyAgent: () => false,
    inferAgentProvider: () => 'claude',
    isClaudeProvider: (p) => p === 'claude',
    isGodAgent: () => false,
    hive: new Proxy({
      enabled: () => true,
      registry: () => ({ agents: {} }),
      appendLog: (e) => logs.push(e),
      ensureAgent: async () => { logs.push({ kind: 'ensure-called' }); return { args: [], env: {}, cwd: injCwd }; },
      sessionCardOf: () => null,
      tasks: () => []
    }, { get: (t, k) => (k in t ? t[k] : noop) }),
    ensureClaudePermissionsAccepted: (cwd) => { trusted.push(cwd); return trust(cwd); },
    argsWithAutoModeFlag: (a) => [...a],
    agentLabel,
    withAgentSessionName,
    withBossRemoteControl,
    knowledge: { active: () => false, env: () => ({}) },
    memory: { active: () => false, env: () => ({}) },
    mergeRepos: () => ({}),
    integrations: { getSecret: () => null },
    creditsOnlyAnchors: () => ({}),
    creditsOnlySpawnCheck: () => ({ ok: true }),
    ptyManager: { isCommandAvailable: () => true, spawn: () => { throw new Error('spawned'); } }
  };
  return { bindings, logs, trusted };
}

test('spawn refuses an untrusted Claude cwd with a logged reason', async () => {
  const h = harness({ trust: () => ({ trusted: false, reason: 'write failed' }), injCwd: '/scratch/w/repo-4719' });
  const spawn = spawnWith(h.bindings);
  const result = await spawn({ id: 'pty-w', cwd: '/home/u/repo', command: 'claude', args: [], hive: { id: 'w', name: 'W', cwd: '/home/u/repo' } }, null)
    .catch((e) => ({ threw: e.message + (process.env.TRUST_DEBUG ? e.stack : '') }));
  assert.equal(result.threw, undefined, 'spawn stopped before the trust call: ' + result.threw);
  assert.equal(result.ok, false);
  assert.match(result.error, /trust/i);
  const row = h.logs.find((l) => l.kind === 'claude-trust-refused');
  assert.ok(row, 'claude-trust-refused logged');
  assert.equal(row.reason, 'write failed');
});

test('the folder trusted is the card worktree ensureAgent moved the session to', async () => {
  const h = harness({ trust: () => ({ trusted: false, reason: 'x' }), injCwd: '/scratch/w/repo-4719' });
  const spawn = spawnWith(h.bindings);
  await spawn({ id: 'pty-w', cwd: '/home/u/repo', command: 'claude', args: [], hive: { id: 'w', name: 'W', cwd: '/home/u/repo' } }, null).catch(() => {});
  assert.ok(h.logs.some((l) => l.kind === 'ensure-called'), JSON.stringify(h.logs));
  assert.deepEqual(h.trusted, ['/scratch/w/repo-4719']);
  assert.equal(h.logs.find((l) => l.kind === 'claude-trust-refused')?.cwd, '/scratch/w/repo-4719');
});