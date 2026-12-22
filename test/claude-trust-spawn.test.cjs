'use strict';
// Card 4837: the spawn itself (spawnAgentProcess), not just the trust helper, must refuse a Claude start whose
// cwd cannot be trusted, and the cwd it trusts must be the one Claude is launched in (hive.ensureAgent can
// replace opts.cwd with the card worktree / scratch folder before the trust call).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { agentLabel, withAgentSessionName } = loadTs('src/main/agentSessionName.ts');

const GLOBALS = new Set(['console', 'Object', 'Array', 'JSON', 'String', 'Error', 'Promise', 'Set', 'Map', 'Date', 'Math',
  'Number', 'Boolean', 'Symbol', 'RegExp', 'undefined', 'NaN', 'Infinity', 'parseInt', 'parseFloat', 'isNaN', 'Buffer',
  'setTimeout', 'clearTimeout', 'process', 'Intl', 'WeakMap', 'WeakSet', 'URL', 'Reflect']);

// spawnAgentProcess with its module scope replaced: bindings we name are real, every other free name is a
// do-nothing function, so the body runs to the trust call and stops at the first value it cannot get.
function spawnWith(bindings) {
  const file = path.join(__dirname, '..', 'src', 'main', 'mainSpawn.ts');
  const source = fs.readFileSync(file, 'utf8');
  const ast = ts.createSourceFile('mainSpawn.ts', source, ts.ScriptTarget.Latest, true);
  const fn = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === 'spawnAgentProcess');
  const code = ts.transpileModule(fn.getText(ast).replace(/^export\s+/, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const noop = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : noop), apply: () => undefined });
  const scope = new Proxy({}, {
    has: (_t, k) => typeof k === 'string' && !GLOBALS.has(k) && k !== 'arguments' && k !== 'opts' && k !== 'owner',
    get: (_t, k) => (k === Symbol.unscopables ? undefined : (k in bindings ? bindings[k] : noop))
  });
  return new Function('scope', 'with (scope) {' + code + '\nreturn spawnAgentProcess; }')(scope);
}

const noop = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : noop), apply: () => undefined });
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
