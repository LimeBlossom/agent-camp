'use strict';

// Card snip-20261208-161052: runs the index.ts functions every agy launch and every rendered agy
// screen pass through, with spies for what they call.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { AgyTrustWatch } = loadTs('src/main/quotaWatch.ts');
const source = indexSource();
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
const LIVE_PROMPT = fs.readFileSync(path.join(__dirname, 'fixtures', 'agy-trust.screen.txt'), 'utf8');
const READY = fs.readFileSync(path.join(__dirname, 'fixtures', 'agy-ready.screen.txt'), 'utf8');

function fnNode(name) {
  const node = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name);
  assert.ok(node, `production function ${name} exists in src/main/index.ts`);
  return node;
}

function load(names, bindings) {
  const bodies = names.map((n) => fnNode(n).getText(ast)).join('\n');
  const compiled = ts.transpileModule(bodies, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  return new Function(...Object.keys(bindings), `${compiled}\nreturn { ${names.join(',')} };`)(...Object.values(bindings));
}

function preTrustHarness() {
  const trusted = [];
  const fns = load(['preTrustAgyLaunch'], {
    ensureAgyWorkspaceTrust: (dirs) => trusted.push(dirs),
    hiveScratchRoot: () => '/scratch',
    join: path.posix.join
  });
  return { ...fns, trusted };
}

test('every antigravity launch is pre-trusted: a hive agent gets its cwd and scratch folder, a non-hive launch its cwd', () => {
  const h = preTrustHarness();
  h.preTrustAgyLaunch('antigravity', { cwd: '/scratch/tepig/munder-difflin-Tepig', hive: { id: 'tepig' } });
  h.preTrustAgyLaunch('antigravity', { cwd: '/work/project' });
  assert.deepEqual(h.trusted, [['/scratch/tepig/munder-difflin-Tepig', '/scratch/tepig'], ['/work/project']]);
});

test('other engines never touch agy trust', () => {
  const h = preTrustHarness();
  for (const provider of ['claude', 'codex', 'qwen']) h.preTrustAgyLaunch(provider, { cwd: '/work/project', hive: { id: 'tepig' } });
  assert.deepEqual(h.trusted, []);
});

test('spawnAgentProcess pre-trusts unconditionally, right before the PTY starts', () => {
  const body = fnNode('spawnAgentProcess').body.statements;
  const at = (pred) => body.findIndex((s) => pred(s.getText(ast)));
  const preTrust = at((t) => /^preTrustAgyLaunch\(provider, opts\);$/.test(t));
  const spawn = at((t) => t.startsWith('const res = ptyManager.spawn({ ...opts'));
  assert.ok(preTrust >= 0, 'the pre-trust call is a top-level statement of spawnAgentProcess, under no condition');
  assert.ok(spawn > preTrust, 'the pre-trust runs before ptyManager.spawn');
  assert.equal(source.match(/preTrustAgyLaunch\(/g).length, 2, 'one definition and one call');
});

function screenHarness() {
  const logged = [];
  const beats = [];
  const watch = new AgyTrustWatch();
  const fns = load(['noteAgyTrustScreen'], {
    agyTrustWatch: watch,
    hive: { appendLog: (e) => logged.push(e) },
    scheduleLimitBeat: (ms) => beats.push(ms)
  });
  return { ...fns, logged, beats, watch };
}

test('a live trust prompt is logged once as an engine failure and runs the limit beat at once', () => {
  const h = screenHarness();
  h.noteAgyTrustScreen('tepig', LIVE_PROMPT, '/scratch/tepig', 100);
  h.noteAgyTrustScreen('tepig', LIVE_PROMPT, '/scratch/tepig', 100);
  assert.deepEqual(h.logged, [{ kind: 'agy-folder-trust-stall', agentId: 'tepig', cwd: '/scratch/tepig', engineFailure: true }]);
  assert.deepEqual(h.beats, [500]);
  assert.equal(h.watch.isFailed('tepig', Date.now()), true);
});

test('a ready screen or quoted trust text neither logs nor runs the beat', () => {
  const h = screenHarness();
  h.noteAgyTrustScreen('tepig', READY, '/scratch/tepig', 100);
  h.noteAgyTrustScreen('tepig', 'grep -rn "Do you trust the contents of this project?" src/', '/scratch/tepig', 200);
  assert.deepEqual(h.logged, []);
  assert.deepEqual(h.beats, []);
});

test('the PTY output observer hands every rendered agy screen to noteAgyTrustScreen', () => {
  assert.match(source, /\(screen\) => \{\s*if \(ptyToAgent\.get\(ptyId\) !== agentId \|\| liveSessions\.get\(agentId\)\?\.atMs !== launchAt\) return;\s*noteAgyTrustScreen\(agentId, screen, launchCwd, launchAt\);/);
});
