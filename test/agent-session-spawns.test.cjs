'use strict';
/**
 * Card camp-crash-leaves-old-sessions: the three ways Camp starts an agent session (terminal, hidden check, SDK wake)
 * all go through AgentSessions, which sweeps, sets the identity the next sweep reads, and binds. A session that
 * skipped it would outlive a crash with nothing to find it by.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const nodePty = require('node-pty');
const loadTs = require('../test-support/load-ts.cjs');
const { until } = require('../test-support/wait.cjs');

const REPO = path.join(__dirname, '..');
const KEY = 'sk-ant-test-0123456789';

function setup(t, { exits = true, leftover = false, order = [], systemd = { startLifeline: () => ({ alive: () => true }) } } = {}) {
  const { AgentSessions, configureAgentSessions } = loadTs('src/main/agentSession.ts');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-session-spawns-')));
  // Records its argv, then runs what follows "--", as a scope would.
  fs.writeFileSync(path.join(dir, 'systemd-run'), `#!/bin/bash\nprintf '%s\\n' "$@" > "${dir}/argv"\nwhile [ "\${1#-}" != "$1" ]; do if [ "$1" = -- ]; then shift; break; fi; shift; done; exec "$@"\n`, { mode: 0o755 });
  let left = leftover ? [{ pid: 2 ** 22 + 9, ppid: 1, start: 1, startedAt: 1, args: 'claude', env: { AGENT_ID: 'old', HIVE_ROOT: dir }, cgroup: '/x.scope' }] : [];
  const sessions = new AgentSessions({
    hiveRoot: dir, ledgerFile: path.join(dir, 'sessions.json'), log: () => {},
    procs: () => left, kill: () => { left = []; order.push('ended'); }, graceMs: 0, systemd
  });
  const calls = [];
  const { started, ended } = sessions;
  sessions.started = (s) => { calls.push(['started', s.agentId]); return started.call(sessions, s); };
  sessions.ended = (pid) => { calls.push(['ended']); return ended.call(sessions, pid); };
  configureAgentSessions(sessions);
  const spawned = [];
  const realSpawn = nodePty.spawn;
  nodePty.spawn = (file, args, opts) => {
    spawned.push({ file, args, env: opts.env });
    order.push('spawned');
    return { pid: 2 ** 22 + 1, onData: () => ({ dispose() {} }), onExit: (cb) => { if (exits) setImmediate(() => cb({ exitCode: 0 })); return { dispose() {} }; }, write() {}, resize() {}, kill() {} };
  };
  t.after(() => { nodePty.spawn = realSpawn; configureAgentSessions(null); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, spawned, calls };
}
const isBound = (args) => args.some((a) => a.startsWith('--property=BindsTo=camp-life-'));

test('PTY: bound, and environ of the spawned fake has both AGENT_ID and HIVE_ROOT', (t) => {
  const { dir, spawned } = setup(t);
  const { PtyManager } = loadTs('src/main/pty.ts');
  const res = new PtyManager().spawn({ id: 'pty-1', cwd: dir, command: '/bin/cat', env: { AGENT_ID: 'tepig', HIVE_ROOT: dir } });
  assert.equal(res.ok, true, res.error);
  assert.ok(isBound(spawned[0].args), spawned[0].args.join(' '));
  assert.equal(spawned[0].env.AGENT_ID, 'tepig');
  assert.equal(spawned[0].env.HIVE_ROOT, dir);
});

test('a terminal that is no agent (the plain shell) is not bound as one', (t) => {
  const { dir, spawned } = setup(t);
  const { PtyManager } = loadTs('src/main/pty.ts');
  new PtyManager().spawn({ id: 'pty-2', cwd: dir, command: '/bin/cat' });
  assert.ok(!spawned[0].args.some((a) => a.startsWith('--unit=camp-agent-')));
});

test('natural exit, kill and killAll each take the session off the ledger', async (t) => {
  const { PtyManager } = loadTs('src/main/pty.ts');
  const ways = { exit: () => {}, kill: (m) => m.kill('p'), killAll: (m) => m.killAll() };
  for (const [name, end] of Object.entries(ways)) {
    await t.test(name, async (tt) => {
      const { dir, calls } = setup(tt, { exits: name === 'exit' });
      const mgr = new PtyManager();
      assert.equal(mgr.spawn({ id: 'p', cwd: dir, command: '/bin/cat', env: { AGENT_ID: 'tepig', HIVE_ROOT: dir } }).ok, true);
      end(mgr);
      await until(() => calls.some(([what]) => what === 'ended'));
      assert.deepEqual(calls[0], ['started', 'tepig']);
    });
  }
});

test('hidden: bound, and environ of the spawned fake has the marker and no AGENT_ID', async (t) => {
  const { dir, spawned } = setup(t);
  const { runHiddenClaude } = loadTs('src/main/hiddenClaude.ts');
  const before = process.env.AGENT_ID;
  process.env.AGENT_ID = 'whoever-restarted-camp';
  t.after(() => { if (before === undefined) delete process.env.AGENT_ID; else process.env.AGENT_ID = before; });
  await runHiddenClaude('hello', { cwd: dir, command: '/bin/cat' });
  assert.ok(isBound(spawned[0].args));
  assert.equal(spawned[0].env.CAMP_HIDDEN_HIVE, dir);
  assert.ok(!('AGENT_ID' in spawned[0].env));
});

test('SDK: argv of each of the three has BindsTo (PTY and hidden above), and the runner gets the identity the minimal env drops', async (t) => {
  const { dir, calls } = setup(t);
  const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');
  const broker = new CreditsJobBroker({
    hiveRoot: () => dir, agent: () => ({ cwd: dir, extraDirs: [] }), allowed: () => true, getKey: () => KEY,
    notify: () => {}, log: () => {}, resultsRoot: () => path.join(dir, 'results'),
    parentEnv: () => ({ PATH: dir + path.delimiter + process.env.PATH, HOME: dir })
  });
  const script = path.join(dir, 'dump.mjs');
  fs.writeFileSync(script, 'console.log(JSON.stringify({ a: process.env.AGENT_ID, h: process.env.HIVE_ROOT }));');
  const res = await broker.runCamp(script, [], 60, 'wake-1', { agentId: 'pichu' });
  assert.deepEqual(JSON.parse(res.stdout.trim().split('\n')[0]), { a: 'pichu', h: dir });
  assert.ok(isBound(fs.readFileSync(path.join(dir, 'argv'), 'utf8').split('\n')));
  assert.deepEqual(calls, [['started', 'pichu'], ['ended']], 'on the ledger for the length of the wake');
});

/** Runs the real SDK runner against a fake SDK that reports the environment it would give the claude child. */
function childEnv(t, payloadEnv) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-sdk-identity-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const pkg = path.join(base, 'sdk', 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(base, 'sdk', 'package.json'), '{"name":"h"}');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', version: '0.0.1', type: 'module', exports: './index.mjs' }));
  const cap = path.join(base, 'cap.json');
  fs.writeFileSync(path.join(pkg, 'index.mjs'), `import { spawnSync } from 'node:child_process';
export async function* query({ options }) {
  spawnSync(process.execPath, ['-e', ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(cap)}, JSON.stringify(process.env))`)}], { env: options.env });
  yield { type: 'result', subtype: 'success', is_error: false, session_id: 's', result: 'ok', num_turns: 1, total_cost_usd: 0, usage: {} };
}`);
  const payload = path.join(base, 'payload.json');
  fs.writeFileSync(payload, JSON.stringify({ agentId: 'pichu', wake: 'todo', cwd: base, homeDir: path.join(base, 'home'), prompt: 'go', ...(payloadEnv ? { env: payloadEnv } : {}) }));
  const r = spawnSync(process.execPath, [path.join(REPO, 'resources', 'agent-sdk-worker-runner.mjs'), payload, path.join(base, 'sdk')], {
    encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
    env: { PATH: process.env.PATH, CAMP_CONSOLE_KEY: KEY, AGENT_ID: 'pichu', HIVE_ROOT: '/the/hive' }
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(fs.readFileSync(cap, 'utf8'));
}

test('real runner with a fake SDK whose child dumps its environ; payload.env absent, then with wrong AGENT_ID and HIVE_ROOT: the child has the right two both times', (t) => {
  for (const payloadEnv of [undefined, { AGENT_ID: 'someone-else', HIVE_ROOT: '/elsewhere', KEPT: 'yes' }]) {
    const env = childEnv(t, payloadEnv);
    assert.deepEqual([env.AGENT_ID, env.HIVE_ROOT], ['pichu', '/the/hive']);
    if (payloadEnv) assert.equal(env.KEPT, 'yes');
  }
});

test('no systemd, first spawn is PTY, hidden, then SDK (three cases): leftover ended before that spawn returns', async (t) => {
  const { PtyManager } = loadTs('src/main/pty.ts');
  const { runHiddenClaude } = loadTs('src/main/hiddenClaude.ts');
  const { CreditsJobBroker } = loadTs('src/main/creditsJob.ts');
  const firsts = {
    PTY: (dir) => new PtyManager().spawn({ id: 'p', cwd: dir, command: '/bin/cat', env: { AGENT_ID: 'tepig', HIVE_ROOT: dir } }),
    hidden: (dir) => runHiddenClaude('hello', { cwd: dir, command: '/bin/cat' }),
    SDK: async (dir, order) => {
      const script = path.join(dir, 'noop.mjs');
      fs.writeFileSync(script, 'console.log("ran");');
      const res = await new CreditsJobBroker({
        hiveRoot: () => dir, agent: () => ({ cwd: dir, extraDirs: [] }), allowed: () => true, getKey: () => KEY,
        notify: () => {}, log: () => {}, resultsRoot: () => path.join(dir, 'results'), parentEnv: () => ({ PATH: process.env.PATH, HOME: dir })
      }).runCamp(script, [], 60, 'wake-1', { agentId: 'pichu', onData: () => order.push('spawned') });
      assert.match(res.stdout, /ran/);
    }
  };
  for (const [name, first] of Object.entries(firsts)) {
    await t.test(name, async (tt) => {
      const order = [];
      const { dir } = setup(tt, { systemd: null, order, leftover: true });
      await first(dir, order);
      assert.equal(order[0], 'ended', order.join(', '));
      assert.ok(order.includes('spawned'));
    });
  }
});

test('source guard fails on an agent spawn that bypasses the helper', () => {
  // Not agent sessions: short probes and background tools that end by themselves.
  const PROBES = new Set(['agyQuota.ts', 'hiveDocs.ts', 'memory.ts', 'mainServices.ts', 'agentScope.ts', 'agentSession.ts']);
  const main = path.join(REPO, 'src', 'main');
  const bypass = fs.readdirSync(main, { recursive: true }).filter((f) => f.endsWith('.ts') && !PROBES.has(f)).filter((f) => {
    const code = fs.readFileSync(path.join(main, f), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    return /\binAgentScope\(/.test(code) || (/\bpty\.spawn\(/.test(code) && !/\.prepare\(/.test(code));
  });
  assert.deepEqual(bypass, [], 'start agent sessions through agentSessions().prepare()');
  assert.match(fs.readFileSync(path.join(main, 'creditsJob.ts'), 'utf8'), /\.prepare\(/, 'SDK wakes too');
});
