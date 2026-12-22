'use strict';

// agent-sdk worker engine: runner (strict CAMP_CONSOLE_KEY, resume args, caps, usage) and
// main/agentSdkWorker.ts (payload, resume-miss retry, metering, dormant/exit, opt-in engine).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const REPO = path.join(__dirname, '..');
const RUNNER = path.join(REPO, 'resources', 'agent-sdk-worker-runner.mjs');
const KEY = 'sk-ant-promo-secret-555444333';

function tmp(t) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sdk-worker-')));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

function fakeSdk(base, { isError = false, cost = 0.2 } = {}) {
  const sdkDir = path.join(base, 'sdk');
  const pkg = path.join(sdkDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(sdkDir, 'package.json'), '{"name":"h"}');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: '0.0.1', type: 'module', exports: './index.mjs' }));
  const cap = path.join(base, 'cap.json');
  fs.writeFileSync(path.join(pkg, 'index.mjs'), `
import { writeFileSync } from 'node:fs';
export async function* query({ prompt, options }) {
  writeFileSync(${JSON.stringify(cap)}, JSON.stringify({ prompt, options }));
  yield { type: 'assistant', session_id: 'sess-new', message: { content: [{ type: 'text', text: 'working ' + ${JSON.stringify(KEY)} }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } };
  yield { type: 'result', subtype: ${isError ? "'error_max_budget_usd'" : "'success'"}, is_error: ${isError}, session_id: 'sess-new', result: 'done ' + ${JSON.stringify(KEY)}, num_turns: 4, total_cost_usd: ${cost}, usage: { input_tokens: 10, output_tokens: 5 } };
}
`);
  return { sdkDir, cap };
}

/** A runner that has not finished in this long is killed, so a stuck child fails this test by name
 *  instead of hanging the suite (under Electron, process.execPath starts the app). */
const RUNNER_TIMEOUT_MS = 30_000;

function run(base, payload, env) {
  const file = path.join(base, 'payload.json');
  fs.writeFileSync(file, JSON.stringify(payload));
  const { sdkDir, cap } = fakeSdk(base, env?.sdk);
  const r = spawnSync(process.execPath, [RUNNER, file, sdkDir], {
    encoding: 'utf8',
    timeout: RUNNER_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    env: {
      PATH: process.env.PATH,
      ...(process.env.ELECTRON_RUN_AS_NODE === undefined ? {} : { ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE }),
      ...(env?.key === null ? {} : { CAMP_CONSOLE_KEY: KEY }),
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-sub-token'
    }
  });
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`runner did not finish within ${RUNNER_TIMEOUT_MS} ms and was killed (SIGKILL)`);
  return { r, cap: fs.existsSync(cap) ? JSON.parse(fs.readFileSync(cap, 'utf8')) : null };
}

const basePayload = (base, over = {}) => ({ agentId: 'grookey', wake: 'todo', cwd: base, homeDir: path.join(base, 'home'), prompt: 'do the card', ...over });

test('runner refuses without CAMP_CONSOLE_KEY and never reaches the SDK', (t) => {
  const base = tmp(t);
  const { r, cap } = run(base, basePayload(base), { key: null });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /CAMP_CONSOLE_KEY is required/);
  assert.match(r.stderr, /never falls back/);
  assert.equal(cap, null);
});

test('runner: fresh spawn args, key-only env, tools, caps, no subscription credential', (t) => {
  const base = tmp(t);
  const { r, cap } = run(base, basePayload(base, { maxBudgetUsd: 0.4, maxTurns: 7, model: 'claude-x' }));
  assert.equal(r.status, 0, r.stderr);
  const o = cap.options;
  assert.equal(o.cwd, base);
  assert.equal(o.model, 'claude-x');
  assert.equal(o.maxBudgetUsd, 0.4);
  assert.equal(o.maxTurns, 7);
  assert.deepEqual(o.tools, ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash']);
  assert.equal(o.persistSession, true);
  assert.equal(o.resume, undefined);
  assert.equal(o.env.ANTHROPIC_API_KEY, KEY);
  assert.equal(o.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(o.env.HOME, path.join(base, 'home'));
  assert.equal(o.env.CLAUDE_CONFIG_DIR, path.join(base, 'home', '.claude'));
  assert.deepEqual(o.settingSources, []);
  // Commits the worker makes carry no Claude/Anthropic co-author trailer: the SDK's own attribution is off.
  assert.deepEqual(o.settings, { attribution: { commit: '', pr: '' } });
  assert.ok(!fs.existsSync(path.join(base, 'home', '.claude', '.credentials.json')));
});

test('runner: resume passes the tracked sessionId; payload env cannot override credentials', (t) => {
  const base = tmp(t);
  const { r, cap } = run(base, basePayload(base, { sessionId: 'sess-old', env: { ANTHROPIC_API_KEY: 'evil', CLAUDE_CODE_OAUTH_TOKEN: 'x', HIVE_SOCK: '/s' } }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(cap.options.resume, 'sess-old');
  assert.equal(cap.options.env.ANTHROPIC_API_KEY, KEY);
  assert.equal(cap.options.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(cap.options.env.HIVE_SOCK, '/s');
  assert.match(r.stdout, /"resumed":true/);
});

test('runner: streams events, emits usage with tokens/cost/session, redacts the key', (t) => {
  const base = tmp(t);
  const { r } = run(base, basePayload(base));
  assert.ok(!r.stdout.includes(KEY) && !r.stderr.includes(KEY));
  assert.match(r.stdout, /WORKER_EVENT \{"t":"session","sessionId":"sess-new"\}/);
  assert.match(r.stdout, /WORKER_EVENT \{"t":"tool","name":"Bash"/);
  const usage = r.stdout.split('\n').find((l) => l.startsWith('CREDITS_USAGE '));
  const u = JSON.parse(usage.slice('CREDITS_USAGE '.length));
  assert.equal(u.route, 'agent-sdk-worker');
  assert.equal(u.agentId, 'grookey');
  assert.equal(u.cost_usd, 0.2);
  assert.equal(u.input_tokens, 10);
  assert.equal(u.session_id, 'sess-new');
});

test('runner: SDK error result exits 1', (t) => {
  const base = tmp(t);
  const { r } = run(base, basePayload(base), { sdk: { isError: true } });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /"is_error":true/);
});

test('runner refuses a relative homeDir or missing prompt', (t) => {
  const base = tmp(t);
  assert.equal(run(base, basePayload(base, { homeDir: 'rel' })).r.status, 2);
  assert.equal(run(base, basePayload(base, { prompt: '  ' })).r.status, 2);
});

const mod = () => loadTs('src/main/agentSdkWorker.ts');

function engineWith(over = {}) {
  const { AgentSdkWorkerEngine } = mod();
  const calls = { runs: [], logs: [], sessions: [], pane: [], dormant: [], exits: [], payloads: [], cleared: [] };
  const stdoutOk = [
    'WORKER_EVENT {"t":"session","sessionId":"s2"}',
    'WORKER_EVENT {"t":"text","text":"hello"}',
    'WORKER_EVENT {"t":"tool","name":"Edit","input":"{}"}',
    'WORKER_RESULT_BEGIN', 'all done', 'WORKER_RESULT_END',
    'CREDITS_USAGE {"route":"agent-sdk-worker","cost_usd":0.3,"num_turns":5,"session_id":"s2","is_error":false}'
  ].join('\n');
  const deps = {
    hasKey: () => true, runnerScript: () => '/r.mjs', sdkDir: () => '/sdk', agentHome: (id) => `/homes/${id}`,
    scratchRoot: () => '/scratch',
    runCamp: async (script, args, timeout, jobId, opts) => {
      calls.runs.push({ script, args, timeout, jobId, opts: { agentId: opts.agentId } });
      const out = over.stdouts?.[calls.runs.length - 1] ?? stdoutOk;
      opts.onData(out);
      return { ok: over.ok ?? true, stdout: out };
    },
    writePayload: (f, j) => calls.payloads.push(JSON.parse(j)), removePayload: () => {},
    getSession: () => over.session, recordSession: (id, s) => calls.sessions.push([id, s]),
    clearSession: (id) => calls.cleared.push(id),
    pane: (id, t) => calls.pane.push(t), log: (e) => calls.logs.push(e),
    hasMoreWork: () => over.more ?? false, setDormant: (id) => calls.dormant.push(id), onExit: (id, r) => calls.exits.push([id, r]),
    defaults: () => ({ maxBudgetUsd: 0.75, maxTurns: 12 }),
    ...over.deps
  };
  return { engine: new AgentSdkWorkerEngine(deps), calls };
}
const req = (over = {}) => ({ agentId: 'grookey', wake: 'todo', cwd: '/wt', prompt: 'go', ...over });

test('buildAgentSdkPayload: defaults, config caps, per-wake override, resume session', () => {
  const { buildAgentSdkPayload } = mod();
  const p = buildAgentSdkPayload(req(), { homeDir: '/h', sessionId: 'abc', defaults: { maxBudgetUsd: 0.75, maxTurns: 12 } });
  assert.equal(p.maxBudgetUsd, 0.75);
  assert.equal(p.maxTurns, 12);
  assert.equal(p.sessionId, 'abc');
  assert.equal(p.model, 'claude-sonnet-5-6');
  const q = buildAgentSdkPayload(req({ maxBudgetUsd: 2, maxTurns: 3 }), { homeDir: '/h' });
  assert.equal(q.maxBudgetUsd, 2);
  assert.equal(q.maxTurns, 3);
  assert.equal('sessionId' in q, false);
  assert.equal(buildAgentSdkPayload(req({ maxBudgetUsd: -1, maxTurns: 1.5 }), { homeDir: '/h' }).maxBudgetUsd, 1);
});

test('wake refuses with no key, never runs, reports exit', async () => {
  const { engine, calls } = engineWith({ deps: { hasKey: () => false } });
  const r = await engine.wake(req());
  assert.equal(r.ok, false);
  assert.equal(r.exit, 'refused');
  assert.match(r.error, /never falls back to the subscription/);
  assert.equal(calls.runs.length, 0);
  assert.equal(calls.exits.length, 1);
});

test('a wake runs at its full ask with no estimate gate in the engine', async () => {
  const { engine, calls } = engineWith();
  const r = await engine.wake(req());
  assert.equal(r.ok, true);
  assert.equal(calls.payloads[0].maxBudgetUsd, 0.75);
  assert.equal(calls.runs.length, 1);
});

test('wake: bills usage to the worker, resumes tracked session, streams pane, records session, goes dormant', async () => {
  const { engine, calls } = engineWith({ session: 's1' });
  const r = await engine.wake(req({ wake: 'rework' }));
  assert.equal(r.ok, true);
  assert.equal(r.resumed, true);
  assert.equal(r.costUsd, 0.3);
  assert.equal(r.turns, 5);
  assert.equal(r.text, 'all done');
  assert.equal(calls.payloads[0].sessionId, 's1');
  assert.equal(calls.payloads[0].wake, 'rework');
  assert.equal(calls.runs[0].opts.agentId, 'grookey');
  assert.equal(calls.payloads[0].maxBudgetUsd, 0.75);
  assert.deepEqual(calls.sessions, [['grookey', 's2']]);
  assert.ok(calls.pane.join('').includes('hello'));
  assert.ok(calls.pane.join('').includes('[Edit]'));
  assert.deepEqual(calls.dormant, ['grookey']);
  assert.equal(r.dormant, true);
  const log = calls.logs.find((l) => l.kind === 'agent-sdk-wake');
  assert.equal(log.ok, true);
  assert.equal(log.costUsd, 0.3);
});

test('wake: more work keeps the worker awake; every wake kind is accepted', async () => {
  for (const wake of ['todo', 'doing', 'rework', 'inbox']) {
    const { engine, calls } = engineWith({ more: true });
    const r = await engine.wake(req({ wake }));
    assert.equal(r.ok, true);
    assert.equal(r.dormant, false);
    assert.equal(calls.dormant.length, 0);
  }
  const { engine } = engineWith();
  assert.equal((await engine.wake(req({ wake: 'bogus' }))).exit, 'refused');
});

test('wake: failed run calls onExit, is not dormant, and still records spend text', async () => {
  const bad = ['CREDITS_USAGE {"route":"agent-sdk-worker","cost_usd":0.9,"is_error":true,"subtype":"error_max_budget_usd"}'].join('\n');
  const { engine, calls } = engineWith({ ok: false, stdouts: [bad] });
  const r = await engine.wake(req());
  assert.equal(r.ok, false);
  assert.equal(r.exit, 'error');
  assert.equal(r.costUsd, 0.9);
  assert.equal(calls.dormant.length, 0);
  assert.equal(calls.exits.length, 1);
});

test('wake: a missing resumed session is cleared and retried once fresh', async () => {
  const miss = 'CREDITS_USAGE {"route":"agent-sdk-worker","is_error":true,"error":"No conversation found with session ID s1"}';
  const { engine, calls } = engineWith({ session: 's1', ok: true, stdouts: [miss] });
  const r = await engine.wake(req());
  assert.equal(r.ok, true);
  assert.equal(calls.runs.length, 2);
  assert.deepEqual(calls.cleared, ['grookey']);
  assert.equal(calls.payloads[0].sessionId, 's1');
  assert.equal('sessionId' in calls.payloads[1], false);
});

test('wake: single flight per agent', async () => {
  let release;
  const gate = new Promise((res) => { release = res; });
  const { engine } = engineWith({ deps: { runCamp: async (...a) => { await gate; a[4].onData(''); return { ok: true, stdout: '' }; } } });
  const first = engine.wake(req());
  const second = await engine.wake(req());
  assert.equal(second.exit, 'refused');
  assert.match(second.error, /already has/);
  release();
  await first;
});

test('agent-sdk is opt-in: only chosen when an engines list names it', () => {
  const ec = loadTs('src/main/engineChoice.ts');
  assert.ok(!Object.values(ec.KIND_ENGINES).flat().includes('agent-sdk'));
  const none = ec.chooseEngine(['claude'], {}, () => true);
  assert.equal(none.engine.id, 'claude');
  const named = ec.parseEngineList(['agent-sdk']);
  assert.deepEqual(named, ['agent-sdk']);
  assert.equal(ec.engineFor('claude', 'claude-sonnet-5-6'), 'claude');
  const blocked = ec.chooseEngine(['agent-sdk'], {}, () => true, (e) => e.id === 'agent-sdk');
  assert.equal(blocked, null);
});

// ── wake wiring: scheduler picks, pane streaming, opt-in enrollment ─────────────────────────
const sched = () => loadTs('src/main/agentSdkScheduler.ts');

function schedDeps(over = {}) {
  const calls = { wakes: [], pane: [], log: [] };
  const deps = {
    enrolled: () => ['grookey'],
    cwdOf: () => '/wt/grookey',
    tasks: () => [{ id: 'c1', assignee: 'grookey', status: 'todo' }],
    inbox: () => [],
    prompt: (id, pick) => `prompt ${id} ${pick.kind}`,
    wake: async (req) => { calls.wakes.push(req); return { ok: true, exit: 'done', text: '', turns: 3, costUsd: 0.12, resumed: false, dormant: true }; },
    pane: (id, text) => calls.pane.push([id, text]),
    log: (e) => calls.log.push(e),
    ...over
  };
  return { deps, calls };
}

test('pickAgentSdkWake maps work to todo / doing / rework / inbox', () => {
  const { pickAgentSdkWake } = sched();
  const t = (status) => [{ id: 'c1', assignee: 'a', status }];
  assert.equal(pickAgentSdkWake('a', t('todo'), []).kind, 'todo');
  assert.equal(pickAgentSdkWake('a', t('doing'), []).kind, 'doing');
  assert.equal(pickAgentSdkWake('a', t('doing'), [{ id: 'm1', to: 'a', from: 'boss', act: 'request', rework: 'c1' }]).kind, 'rework');
  assert.equal(pickAgentSdkWake('a', [], [{ id: 'm1', to: 'a', from: 'boss', act: 'request' }]).kind, 'inbox');
  assert.equal(pickAgentSdkWake('a', t('done'), []), null);
});

test('scheduler wakes an enrolled agent with work, in its worktree, and streams to the pane', async () => {
  const { AgentSdkScheduler } = sched();
  const { deps, calls } = schedDeps();
  const woken = await new AgentSdkScheduler(deps).tick();
  assert.deepEqual(woken, ['grookey']);
  assert.equal(calls.wakes.length, 1);
  assert.equal(calls.wakes[0].wake, 'todo');
  assert.equal(calls.wakes[0].cwd, '/wt/grookey');
  assert.equal(calls.wakes[0].fresh, false);
  const text = calls.pane.map((p) => p[1]).join('');
  assert.match(text, /agent-sdk wake: todo/);
  assert.match(text, /done, dormant/);
  assert.match(text, /\$0\.12, 3 turns/);
  assert.ok(!/[^\r]\n/.test(text), 'pane text uses CRLF');
});

test('a rework wake starts a fresh session', async () => {
  const { AgentSdkScheduler } = sched();
  const { deps, calls } = schedDeps({ inbox: () => [{ id: 'm1', to: 'grookey', from: 'boss', act: 'request', rework: 'c1' }] });
  await new AgentSdkScheduler(deps).tick();
  assert.equal(calls.wakes[0].wake, 'rework');
  assert.equal(calls.wakes[0].fresh, true);
});

test('scheduler never wakes an unenrolled, held, idle, or already-running agent', async () => {
  const { AgentSdkScheduler } = sched();
  let r = schedDeps({ enrolled: () => [] });
  assert.deepEqual(await new AgentSdkScheduler(r.deps).tick(), []);
  r = schedDeps({ held: () => true });
  assert.deepEqual(await new AgentSdkScheduler(r.deps).tick(), []);
  r = schedDeps({ tasks: () => [] });
  assert.deepEqual(await new AgentSdkScheduler(r.deps).tick(), []);
  let release;
  r = schedDeps({ wake: (req) => new Promise((res) => { r.calls.wakes.push(req); release = () => res({ ok: true, exit: 'done', text: '', turns: 1, resumed: false, dormant: false }); }) });
  const s = new AgentSdkScheduler(r.deps);
  const first = s.tick();
  assert.equal(s.isRunning('grookey'), true);
  assert.deepEqual(await s.tick(), []);
  release();
  await first;
  assert.equal(r.calls.wakes.length, 1);
  assert.equal(s.isRunning('grookey'), false);
});

test('a refused wake (no key) shows in the pane and a missing worktree is logged, not woken', async () => {
  const { AgentSdkScheduler } = sched();
  let r = schedDeps({ wake: async () => ({ ok: false, exit: 'refused', text: '', turns: 0, error: 'no Console key', resumed: false, dormant: false }) });
  await new AgentSdkScheduler(r.deps).tick();
  assert.match(r.calls.pane.map((p) => p[1]).join(''), /refused: no Console key/);
  r = schedDeps({ cwdOf: () => undefined });
  assert.deepEqual(await new AgentSdkScheduler(r.deps).tick(), []);
  assert.equal(r.calls.wakes.length, 0);
  assert.equal(r.calls.log[0].exit, 'refused');
});

test('engine: fresh wake skips resume even with a tracked session', async () => {
  const { AgentSdkWorkerEngine } = mod();
  const payloads = [];
  const engine = new AgentSdkWorkerEngine({
    hasKey: () => true, runnerScript: () => '/r.mjs', sdkDir: () => '/sdk', agentHome: () => '/h', scratchRoot: () => '/s',
    runCamp: async () => ({ ok: true, stdout: 'CREDITS_USAGE {"cost_usd":0.1,"num_turns":1,"session_id":"s2"}' }),
    writePayload: (_f, json) => payloads.push(JSON.parse(json)), removePayload: () => {},
    getSession: () => 'tracked', recordSession: () => {}, pane: () => {}, log: () => {}
  });
  await engine.wake({ agentId: 'a', wake: 'rework', cwd: '/wt', prompt: 'p', fresh: true });
  await engine.wake({ agentId: 'a', wake: 'todo', cwd: '/wt', prompt: 'p' });
  assert.equal(payloads[0].sessionId, undefined);
  assert.equal(payloads[1].sessionId, 'tracked');
});

test('index.ts wiring: opt-in enrollment, pane IPC, beat, and the no-PTY guards', () => {
  const src = indexSource();
  assert.match(src, /readConfig\(\)\.agentSdkAgents \?\? \[\]\)\.includes\(id\)/);
  assert.match(src, /wc\.send\(`pty:data:\$\{id\}`/);
  assert.match(src, /setInterval\(runAgentSdkBeat/);
  assert.match(src, /cfgLaunch\.agentSdkAgents \?\? \[\]\)\.includes\(agentId\)/);
  assert.match(src, /chooseSpawnEngine\(engines,/); // behaviour is covered by the chooseSpawnEngine test
  assert.ok(!/pick\.engine\.id === 'agent-sdk'\) \{ fail\(/.test(src), 'agent-sdk falls through instead of aborting the spawn');
});
