'use strict';

// Card task-20261208164242-2417 (restart stage 1a): runs the index.ts wiring of the resume record and
// the drain, extracted from the source with spies for what it calls.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { indexSource } = require('../test-support/main-source.cjs');

const source = indexSource();
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);

function fnNode(name) {
  const node = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name);
  assert.ok(node, `production function ${name} exists in src/main/index.ts`);
  return node;
}

function constNode(name) {
  const node = ast.statements.find((n) => ts.isVariableStatement(n) && n.declarationList.declarations.some((d) => d.name.getText(ast) === name));
  assert.ok(node, `top-level const ${name} exists in src/main/index.ts`);
  return node;
}

function run(text, names, bindings) {
  const compiled = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  return new Function(...Object.keys(bindings), `${compiled}\nreturn { ${names.join(',')} };`)(...Object.values(bindings));
}
const load = (names, bindings) => run(names.map((n) => fnNode(n).getText(ast)).join('\n'), names, bindings);

const PTYS = [{ id: 'p-god', pid: 11 }, { id: 'p-w1', pid: 12 }, { id: 'p-w2', pid: 13 }, { id: 'p-dead', pid: 14 }, { id: 'p-none', pid: 15 }];
const PTY_TO_AGENT = new Map([['p-god', 'god'], ['p-w1', 'w1'], ['p-w2', 'w2'], ['p-dead', 'w9']]);
const isAlive = (pid) => pid !== 14;

test('resumeLiveAgents: one entry per live PTY agent with its engine, cwd, session, model, card and step', () => {
  const { resumeLiveAgents } = load(['resumeLiveAgents'], {
    ptyManager: { list: () => PTYS },
    ptyToAgent: PTY_TO_AGENT,
    isAlive,
    liveSessions: new Map([
      ['god', { atMs: 1, provider: 'claude', cwd: '/work/hive' }],
      ['w1', { atMs: 1, provider: 'codex', cwd: '/work/w1' }],
      ['w2', { atMs: 1, provider: 'antigravity', cwd: '/work/w2' }],
      ['w9', { atMs: 1, provider: 'claude', cwd: '/work/w9' }]
    ]),
    hive: { lastSession: (id) => ({ god: 's-god', w1: 't-w1' })[id], tasks: () => ({ tasks: [{ id: 'card-1', steps: [] }] }) },
    tasksOf: (t) => t.tasks,
    liveSessionCard: (id) => (id === 'w1' ? 'card-1' : id === 'w2' ? 'gone-card' : undefined),
    liveModelOf: (id) => (id === 'w1' ? 'gpt-5.5' : undefined),
    currentStep: () => ({ number: 2, total: 3 })
  });
  assert.deepEqual(resumeLiveAgents(), [
    { agentId: 'god', engine: 'claude', cwd: '/work/hive', sessionId: 's-god', model: null, cardId: null, step: null },
    { agentId: 'w1', engine: 'codex', cwd: '/work/w1', sessionId: 't-w1', model: 'gpt-5.5', cardId: 'card-1', step: 2 },
    { agentId: 'w2', engine: 'antigravity', cwd: '/work/w2', sessionId: null, model: null, cardId: 'gone-card', step: null }
  ]);
});

function blockersHarness() {
  return load(['campWorkerBlockers'], {
    ptyManager: { list: () => PTYS },
    ptyToAgent: PTY_TO_AGENT,
    isAlive,
    hive: { tasks: () => ({ tasks: [] }) },
    tasksOf: (t) => t.tasks,
    agentAtRest: () => false
  });
}

test('campWorkerBlockers: a mid-step agent that will resume after the restart does not block it', () => {
  const { campWorkerBlockers } = blockersHarness();
  assert.deepEqual(campWorkerBlockers('god', new Set(['w1'])), ['w2 is mid-step.']);
  assert.deepEqual(campWorkerBlockers('god'), ['w1 is mid-step.', 'w2 is mid-step.'], 'a shutdown (no resume) still waits on every mid-step worker');
});

function restartHarness() {
  const seen = { blockers: [], closing: [], drain: [], write: [] };
  let options;
  class FakeController {
    constructor(o) { options = o; }
    request() {
      const ok = options.beginShutdown(async () => ({ ok: true }), () => {});
      return ok;
    }
  }
  const resumable = new Set(['god', 'w1']);
  const fns = load(['restartCampNow'], {
    hive: { root: () => '/hive', registry: () => ({ godId: 'god', agents: {} }) },
    allowQuit: false,
    closingTime: { isActive: () => false, start: (reason, opts) => { seen.closing.push([reason, opts]); return { ok: true }; } },
    campMaintenanceBlockers: () => [],
    spawns: { active: () => [] },
    weeklyModelCheckPaths: () => ({ pending: '/nope', launcher: '/nope' }),
    CampRestartController: FakeController,
    app: { isPackaged: true, getAppPath: () => '/app' },
    campInstallDir: '/install',
    campArgv: [],
    campPid: 1,
    readCampBuildSha: () => 'a'.repeat(40),
    existsSync: () => false,
    campWorkerBlockers: (sender, skip) => { seen.blockers.push([sender, skip]); return []; },
    startCampRestartWatchdog: () => ({ arm() {}, cancel() {} }),
    teardownAndQuit: () => {},
    beginCampActivity: () => () => {},
    todoNudger: { cancelAll: () => {} },
    campShutdown: null,
    restartResumer: {
      resumable: () => resumable,
      drain: (at, isCancelled) => { seen.drain.push([at, isCancelled]); return Promise.resolve({ ready: true }); },
      write: (meta) => { seen.write.push(meta); return { ok: true, path: '/hive/restart-resume.json' }; }
    }
  });
  return { ...fns, seen, options: () => options, resumable };
}

test('restartCampNow: resumable agents skip the wrap-up and the mid-step refusal; the controller drains and writes the record', async () => {
  const h = restartHarness();
  const result = await h.restartCampNow('god', {});
  assert.equal(result.ok, true);
  assert.equal(h.seen.closing.length, 1);
  const [reason, opts] = h.seen.closing[0];
  assert.equal(reason, 'restart');
  assert.deepEqual([...opts.resumable].sort(), ['god', 'w1'], 'closing time leaves out every agent with a resume record');
  h.options().getBlockers();
  assert.equal(h.seen.blockers.length, 1);
  assert.equal(h.seen.blockers[0][0], 'god');
  assert.deepEqual([...h.seen.blockers[0][1]].sort(), ['god', 'w1'], 'the mid-step refusal skips resumable agents');
  assert.equal(typeof h.options().drain, 'function');
  const isCancelled = () => false;
  await h.options().drain(1234, isCancelled);
  assert.deepEqual(h.seen.drain, [[1234, isCancelled]]);
  assert.equal(typeof h.options().writeResumeRecord, 'function');
  const meta = { restartToken: 'tok', fromSha: 'a'.repeat(40), toSha: 'b'.repeat(40) };
  h.options().writeResumeRecord(meta);
  assert.deepEqual(h.seen.write, [meta]);
});

test('restartResumer is built from the live floor: live agents, open tool calls, Unity runs, the Boss and the hive log', () => {
  let deps;
  const logged = [];
  const live = [{ agentId: 'w1' }];
  const { restartResumer } = run(constNode('restartResumer').getText(ast), ['restartResumer'], {
    RestartResumer: class { constructor(d) { deps = d; } },
    resumeLiveAgents: () => live,
    toolCalls: { calls: (now) => [{ agentId: 'w1', tools: ['Bash'], openMs: now }] },
    unityBroker: { activeRuns: () => [{ id: 'u1/r', agentId: 'u1', startedMs: 0, ageSec: 1, timeoutSec: 600 }] },
    hive: { root: () => '/hive', registry: () => ({ godId: 'god' }), appendLog: (e) => logged.push(e) }
  });
  assert.ok(restartResumer);
  assert.equal(deps.live(), live);
  assert.deepEqual(deps.openCalls(5), [{ agentId: 'w1', tools: ['Bash'], openMs: 5 }]);
  assert.deepEqual([...deps.unityAgents()], ['u1']);
  assert.equal(deps.bossId(), 'god');
  assert.equal(deps.root(), '/hive');
  deps.log({ kind: 'restart-drain' });
  assert.deepEqual(logged, [{ kind: 'restart-drain' }]);
});
